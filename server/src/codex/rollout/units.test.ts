import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { extractUnits } from '../../search/extract.js';
import { parseCodexForIndex } from './parse.js';
import { readCodexRollout } from './view.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-units-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(root, 'codex');

test.after(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:06.000Z';
const T2 = '2026-01-02T03:04:07.000Z';
const T3 = '2026-01-02T03:04:08.000Z';

function writeRollout(lines: unknown[], id = randomUUID()): { file: string; id: string } {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return { file, id };
}

function sessionMeta(): unknown {
  return {
    timestamp: T0,
    type: 'session_meta',
    payload: {
      id: randomUUID(),
      cwd: '/work/app',
      timestamp: T0,
      cli_version: '0.172.0',
      originator: 'cli',
      model_provider: 'provider',
      base_instructions: { text: 'be helpful' },
    },
  };
}

function turnContext(turnId = 'native-1'): unknown {
  return {
    timestamp: T1,
    type: 'turn_context',
    payload: {
      turn_id: turnId,
      cwd: '/work/app',
      model: 'gpt-test',
      approval_policy: 'on-request',
      sandbox_policy: { mode: 'workspace-write' },
    },
  };
}

function taskStarted(turnId = 'native-1'): unknown {
  return {
    timestamp: T1,
    type: 'event_msg',
    payload: { type: 'task_started', turn_id: turnId, started_at: 1767323046, model_context_window: 200_000 },
  };
}

function completed(item: unknown, timestamp: string, turnId = 'native-1'): unknown {
  return {
    timestamp,
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: 'thread-1', turn_id: turnId, item },
  };
}

test('codex index units follow turn aliases and match detail extraction', async () => {
  const userMessage = (id: string, clientId: string, text: string) => ({
    type: 'UserMessage',
    id,
    client_id: clientId,
    content: [{ type: 'text', text }],
  });
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage('u1', 'client-1', 'hello codex'), T2),
    completed(userMessage('u2', 'client-2', 'steered prompt'), T2),
    completed({ type: 'AgentMessage', id: 'a1', text: 'reply one' }, T2),
    completed({ type: 'Reasoning', id: 'r1', summary_text: ['thinking only'] }, T2),
    completed({ type: 'AgentMessage', id: 'a1b', text: 'reply two' }, T3),
  ]);

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const expected = extractUnits(detail.items);
  const index = await parseCodexForIndex(file, id, true, 'first-user-message');
  assert.ok(index);
  assert.deepEqual(index.units, expected);

  assert.deepEqual(
    expected.map((unit) => `${unit.role}:${unit.id}:${unit.turnId}:${unit.text}`),
    [
      'user:user:client-1:client-1:hello codex',
      'user:user:client-2:client-1:steered prompt',
      'assistant:a1:0:client-1:reply one',
      'assistant:a1b:0:client-1:reply two',
    ],
  );
});

test('codex units collect after folding merges assistant blocks across items', async () => {
  const id = randomUUID();
  const { file } = writeRollout(
    [
      sessionMeta(),
      turnContext(),
      taskStarted(),
      {
        timestamp: T2,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'u1',
          role: 'user',
          client_id: 'client-1',
          content: [{ type: 'input_text', text: 'start' }],
        },
      },
      {
        timestamp: T2,
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'm-shared', name: 'functions.read_file', arguments: '{}' },
      },
      {
        timestamp: T2,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm-other',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'between text' }],
        },
      },
      {
        timestamp: T2,
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm-shared',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'merged text' }],
        },
      },
      {
        timestamp: T3,
        type: 'response_item',
        payload: { type: 'function_call', call_id: 'm-shared', name: 'functions.shell', arguments: '{}' },
      },
    ],
    id,
  );

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const assistant = detail.items.find(
    (item): item is Extract<(typeof detail.items)[number], { kind: 'assistant' }> =>
      item.kind === 'assistant' && item.id === 'm-shared',
  );
  assert.ok(assistant);
  assert.equal(assistant.blocks.length, 3);
  assert.deepEqual(
    assistant.blocks.map((block) => block.kind),
    ['tool', 'text', 'tool'],
  );

  const expected = extractUnits(detail.items);
  const index = await parseCodexForIndex(file, id, true, 'first-user-message');
  assert.ok(index);
  assert.deepEqual(index.units, expected);
  // The merged item was opened before `m-other`, so its text comes first even
  // though the text block arrived later.
  assert.deepEqual(
    expected.map((unit) => `${unit.id}:${unit.text}`),
    ['user:client-1:start', 'm-shared:0:merged text', 'm-other:0:between text'],
  );
});

test('codex index bounds long rollouts and reports dropped units', async () => {
  const lines: unknown[] = [sessionMeta(), turnContext(), taskStarted()];
  const count = 25;
  for (let i = 0; i < count; i += 1) {
    lines.push(
      completed(
        { type: 'AgentMessage', id: `a${i}`, text: `${String(i).padStart(2, '0')}:${'q'.repeat(50_000 - 3)}` },
        T2,
      ),
    );
  }
  const { file, id } = writeRollout(lines);
  const index = await parseCodexForIndex(file, id, true, 'first-user-message');
  assert.ok(index);
  assert.ok(index.units);
  assert.equal(index.unitsTruncated, true);
  assert.equal(index.unitsDropped, count - index.units.length);
  assert.ok(index.units.length <= 20);
  assert.ok(index.units.reduce((sum, unit) => sum + unit.text.length, 0) <= 1_000_000);
  assert.equal(index.units[0]?.itemId, 'a0');
  assert.equal(index.units[index.units.length - 1]?.itemId, `a${count - 1}`);

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  assert.equal(extractUnits(detail.items).length, count);
});
