import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseForIndex, parseSessionFile } from './parser.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-pulse-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let sequence = 0;
function transcript(rows: Record<string, unknown>[]): { file: string; id: string } {
  sequence += 1;
  const id = `pulse-${sequence}`;
  const file = path.join(dir, `${id}.jsonl`);
  let previous: string | null = null;
  const body = rows
    .map((row, index) => {
      const uuid = typeof row.uuid === 'string' ? row.uuid : `row-${id}-${index}`;
      const value = {
        sessionId: id,
        timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        parentUuid: previous,
        ...row,
        uuid,
      };
      previous = uuid;
      return JSON.stringify(value);
    })
    .join('\n');
  fs.writeFileSync(file, `${body}\n`);
  return { file, id };
}

const prompt = (text: string) => ({
  type: 'user',
  uuid: `u-${sequence}-${Math.random()}`,
  message: { role: 'user', content: text },
});
const reply = () => ({
  type: 'assistant',
  uuid: `a-${sequence}-${Math.random()}`,
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'ok' }],
  },
});
const end = (extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'turn_duration',
  uuid: `d-${sequence}-${Math.random()}`,
  durationMs: 1_234,
  entrypoint: 'cli',
  ...extra,
});

test('a turn_duration carries duration, content, entrypoint and pending work', () => {
  const { file, id } = transcript([prompt('hello'), reply(), end({ pendingBackgroundAgentCount: 2 })]);
  const result = parseForIndex(file, id, false);
  const turn = result.pulse.lastTurnEnd;
  assert.ok(turn);
  assert.equal(turn.durationMs, 1_234);
  assert.equal(turn.hadContent, true);
  assert.equal(turn.aborted, false);
  assert.equal(turn.open, true);
  assert.equal(turn.entrypoint, 'cli');
  assert.equal(result.pulse.interrupted, false);
  assert.equal(result.pulse.lastActivityAt, '2026-01-01T00:00:01.000Z');
  assert.equal(result.pulse.messageCount, result.summary.messageCount);
});

test('a missing turn_duration leaves the interrupt marker for the fallback path', () => {
  const { file, id } = transcript([prompt('hello'), reply(), prompt('[Request interrupted by user]')]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.lastTurnEnd, null);
  assert.equal(result.pulse.interrupted, true);
});

test('an interrupt before a turn_duration marks that turn aborted', () => {
  const { file, id } = transcript([
    prompt('hello'),
    reply(),
    prompt('[Request interrupted by user for tool use]'),
    end(),
  ]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.lastTurnEnd?.aborted, true);
  // The capture consumes the marker; the next turn starts clean.
  assert.equal(result.pulse.interrupted, false);
});

test('a background wake-up starts a fresh turn and clears a previous abort', () => {
  const { file, id } = transcript([
    prompt('hello'),
    reply(),
    prompt('[Request interrupted by user]'),
    prompt('<task-notification><task-id>t1</task-id></task-notification>'),
  ]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.interrupted, false);
});

test('a real prompt after an abort clears the marker too', () => {
  const { file, id } = transcript([
    prompt('hello'),
    reply(),
    prompt('[Request interrupted by user]'),
    prompt('try again'),
  ]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.interrupted, false);
});

test('the detail parse exposes the same pulse', () => {
  const { file, id } = transcript([prompt('hello'), reply(), end()]);
  const detail = parseSessionFile(file, id, true);
  assert.equal(detail.pulse.lastTurnEnd?.hadContent, true);
});

test('a synthetic assistant row does not count as turn content', () => {
  const { file, id } = transcript([
    prompt('hello'),
    {
      type: 'assistant',
      uuid: 'synthetic',
      message: {
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'No response requested.' }],
      },
    },
    end(),
  ]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.lastTurnEnd?.hadContent, false);
});

const answer = (stopReason = 'end_turn') => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'done' }],
    stop_reason: stopReason,
  },
});
const call = (name: string, input: Record<string, unknown>) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'tool_use', id: 'tool-1', name, input }],
    stop_reason: 'tool_use',
  },
});

test('a terminal answer closes the turn and clears the step', () => {
  const { file, id } = transcript([prompt('hello'), answer()]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.turnEnded, true);
  assert.equal(result.summary.turnEnded, true);
  assert.equal(result.summary.activity, undefined);
});

test('a new prompt reopens the turn', () => {
  const { file, id } = transcript([prompt('hello'), answer(), prompt('again')]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.turnEnded, false);
  assert.equal(result.summary.turnEnded, undefined);
});

test('turn_duration ends the turn unless it still owns background work', () => {
  const quiet = transcript([prompt('hello'), reply(), end()]);
  assert.equal(parseForIndex(quiet.file, quiet.id, false).pulse.turnEnded, true);

  const busy = transcript([prompt('hello'), reply(), end({ pendingBackgroundAgentCount: 1 })]);
  assert.equal(parseForIndex(busy.file, busy.id, false).pulse.turnEnded, false);
});

test('the pulse carries the newest assistant reply for completion notifications', () => {
  const { file, id } = transcript([prompt('hello'), reply(), prompt('again'), end()]);
  const result = parseForIndex(file, id, false, false, 'appended-line', true);
  assert.equal(result.pulse.lastAssistantPreview, 'ok');
});

test('a stop-hook summary is an end marker of its own', () => {
  const { file, id } = transcript([
    prompt('hello'),
    answer(),
    { type: 'system', subtype: 'stop_hook_summary', content: 'hook: done' },
  ]);
  assert.equal(parseForIndex(file, id, false).pulse.turnEnded, true);
});

test('the last tool call is the live step, with a whitelisted input', () => {
  const { file, id } = transcript([
    prompt('hello'),
    call('Read', {
      file_path: '/tmp/a/Message.tsx',
      secret: 'not carried',
    }),
  ]);
  const result = parseForIndex(file, id, false);
  assert.equal(result.pulse.turnEnded, false);
  assert.deepEqual(result.summary.activity, {
    kind: 'tool',
    name: 'Read',
    input: { file_path: '/tmp/a/Message.tsx' },
  });
});

test('thinking and reply blocks become readable step kinds', () => {
  const thinking = transcript([
    prompt('hello'),
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'thinking', thinking: '先看调用方\n再看测试' }],
        stop_reason: 'tool_use',
      },
    },
  ]);
  assert.deepEqual(parseForIndex(thinking.file, thinking.id, false).summary.activity, {
    kind: 'thinking',
    text: '先看调用方\n再看测试',
  });

  const replying = transcript([
    prompt('hello'),
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: '正在改' }],
        stop_reason: 'tool_use',
      },
    },
  ]);
  assert.deepEqual(parseForIndex(replying.file, replying.id, false).summary.activity, {
    kind: 'reply',
    text: '正在改',
  });
});

test('a structured /context row supplies the real window for newer usage', () => {
  const { file, id } = transcript([
    {
      type: 'system',
      subtype: 'local_command',
      content: '<local-command-stdout>## Context Usage\n\n**Tokens:** 7.5k / 200k (4%)</local-command-stdout>',
      contextUsage: {
        model: 'claude-sonnet-4-6',
        total_tokens: 7_500,
        raw_max_tokens: 272_000,
        percentage: 3,
        categories: [{ name: 'System tools', tokens: 5_000, kind: 'used' }],
      },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6[1m]',
        content: [{ type: 'text', text: 'ok' }],
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 300,
          output_tokens: 400,
        },
        stop_reason: 'end_turn',
      },
    },
  ]);
  const context = parseForIndex(file, id, false).summary.context;
  assert.ok(context);
  // The text says 200k; the structured snapshot is exact and wins.
  assert.equal(context.maxTokens, 272_000);
  assert.equal(context.usedTokens, 1_000);
  assert.equal(context.estimated, false);
});
