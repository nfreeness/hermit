import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-subagents-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(dir, 'codex');

const { codexSubagents } = await import('./subagents.js');
const { codexTranscriptFile } = await import('./rollout/scan.js');
const { parseCodexForIndex } = await import('./rollout/parse.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:06.000Z';
const T2 = '2026-01-02T03:04:07.000Z';
const T3 = '2026-01-02T03:04:08.000Z';
const T4 = '2026-01-02T03:04:09.000Z';
const CWD = '/work/app';

function row(timestamp: string, type: string, payload: Record<string, unknown>): unknown {
  return { timestamp, type, payload };
}

function writeRollout(id: string, lines: unknown[]): string {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  __seedSessionIndexForTests([{ backend: 'codex', id, file }]);
  return file;
}

function sessionMeta(id: string, extra: Record<string, unknown> = {}): unknown {
  return row(T0, 'session_meta', {
    id,
    cwd: CWD,
    timestamp: T0,
    cli_version: '0.172.0',
    model_provider: 'provider',
    ...extra,
  });
}

function activity(
  timestamp: string,
  id: string,
  kind: 'started' | 'interacted' | 'interrupted' | 'completed',
  child: string,
): unknown {
  return row(timestamp, 'event_msg', {
    type: 'item_completed',
    item: {
      type: 'SubAgentActivity',
      id,
      kind,
      agent_thread_id: child,
      agent_path: '/root/finder',
      model: 'gpt-test',
    },
  });
}

function childRollout(
  id: string,
  parent: string,
  options: { complete: boolean; aborted?: boolean; tokens?: number },
): string {
  const lines: unknown[] = [
    sessionMeta(id, {
      parent_thread_id: parent,
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: parent,
            depth: 1,
            agent_path: '/root/finder',
            agent_nickname: 'Sagan',
            agent_role: 'worker',
          },
        },
      },
      agent_nickname: 'Sagan',
      agent_role: 'worker',
      agent_path: '/root/finder',
    }),
    row(T0, 'turn_context', { turn_id: 'turn-1', cwd: CWD, model: 'gpt-test' }),
    row(T0, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
    row(T1, 'event_msg', {
      type: 'item_completed',
      turn_id: 'turn-1',
      item: { type: 'UserMessage', id: 'u1', content: [{ type: 'input_text', text: 'find the bug' }] },
    }),
    row(T2, 'event_msg', {
      type: 'item_completed',
      turn_id: 'turn-1',
      item: { type: 'CommandExecution', id: 'call-1', command: ['rg', 'bug'], status: 'completed' },
    }),
    row(T3, 'event_msg', {
      type: 'item_completed',
      turn_id: 'turn-1',
      item: { type: 'AgentMessage', id: 'a1', text: 'found it' },
    }),
    row(T3, 'event_msg', {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 1000, output_tokens: 234, total_tokens: options.tokens ?? 1234 } },
    }),
  ];
  if (options.complete) {
    lines.push(row(T4, 'event_msg', { type: 'task_complete', turn_id: 'turn-1' }));
  }
  if (options.aborted) {
    // The owning process cut the turn: the runtime writes an abort row and a
    // `<turn_aborted>` user-role context row instead of `task_complete`.
    lines.push(
      row(T4, 'response_item', {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<turn_aborted>\nThe user interrupted the previous turn.' }],
      }),
      row(T4, 'event_msg', { type: 'turn_aborted', turn_id: 'turn-1', reason: 'interrupted', duration_ms: 70 }),
    );
  }
  return writeRollout(id, lines);
}

const PARENT = randomUUID();
const DONE = randomUUID();
const LIVE = randomUUID();
const MISSING = randomUUID();
const FAILED = randomUUID();
const NESTED = randomUUID();
const ABORTED = randomUUID();

writeRollout(PARENT, [
  sessionMeta(PARENT),
  row(T0, 'turn_context', { turn_id: 'turn-1', cwd: CWD, model: 'gpt-test' }),
  activity(T1, 'call-1', 'started', DONE),
  activity(T2, 'call-2', 'completed', DONE),
  activity(T2, 'call-3', 'started', LIVE),
  activity(T2, 'call-5', 'started', MISSING),
  activity(T2, 'call-6', 'started', ABORTED),
  row(T2, 'event_msg', {
    type: 'item_completed',
    item: {
      type: 'CollabAgentToolCall',
      id: 'call-4',
      tool: 'sendMessage',
      status: 'completed',
      sender_thread_id: PARENT,
      receiver_thread_ids: [FAILED],
      agents_states: { [FAILED]: { status: 'errored', message: 'boom' } },
    },
  }),
]);
childRollout(DONE, PARENT, { complete: true });
childRollout(LIVE, PARENT, { complete: false });
childRollout(ABORTED, PARENT, { complete: false, aborted: true });

test('a completed child maps to the shared subagent shape', () => {
  const list = codexSubagents.list(PARENT);
  const done = list.find((agent) => agent.agentId === DONE);
  assert.ok(done);
  assert.equal(done.description, 'find the bug');
  assert.equal(done.agentType, 'worker');
  assert.equal(done.status, 'completed');
  assert.equal(done.terminalReason, 'completed');
  assert.equal(done.startedAt, T0);
  assert.equal(done.endedAt, T4);
  assert.equal(done.messageCount, 2);
  assert.equal(done.toolUses, 1);
  assert.equal(done.tokens, 1234);
  assert.equal(done.transcriptMissing, undefined);
});

test('the child transcript is the detail read', () => {
  const detail = codexSubagents.detail(PARENT, DONE);
  assert.ok(detail);
  assert.equal(detail.info.agentId, DONE);
  assert.ok(detail.items.some((item) => item.kind === 'user'));
  assert.ok(detail.items.some((item) => item.kind === 'assistant'));
  assert.ok((detail.turns?.length ?? 0) > 0);
  assert.equal(codexSubagents.detail(PARENT, randomUUID()), null);
});

test('an unfinished child is running only while its owner is live', () => {
  const running = codexSubagents.list(PARENT, { ownerStartedAt: '2026-01-02T03:04:00.000Z' });
  assert.equal(running.find((agent) => agent.agentId === LIVE)?.status, 'running');

  const history = codexSubagents.list(PARENT);
  assert.equal(history.find((agent) => agent.agentId === LIVE)?.status, 'unknown');
  assert.equal(history.find((agent) => agent.agentId === LIVE)?.terminalReason, 'unknown');
});

test('an aborted child turn is terminal, even while its owner is live', () => {
  // A client-side interrupt writes `turn_aborted` instead of `task_complete`;
  // the parent rollout keeps the old `started` activity. The child is stopped,
  // not running.
  const live = codexSubagents.list(PARENT, { ownerStartedAt: '2026-01-02T03:04:00.000Z' });
  const aborted = live.find((agent) => agent.agentId === ABORTED);
  assert.ok(aborted);
  assert.equal(aborted.status, 'stopped');
  assert.equal(aborted.terminalReason, 'interrupted');
  assert.equal(aborted.endedAt, T4);

  // The runtime's `<turn_aborted>` context row is not a user message.
  const detail = codexSubagents.detail(PARENT, ABORTED);
  assert.ok(detail);
  assert.equal(
    detail.items.some((item) => item.kind === 'user' && item.text.includes('<turn_aborted>')),
    false,
  );
});

test('a collab status settles a child whose transcript is missing', () => {
  const failed = codexSubagents.list(PARENT).find((agent) => agent.agentId === FAILED);
  assert.ok(failed);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.terminalReason, 'failed');
  assert.equal(failed.transcriptMissing, true);
  assert.equal(failed.tokens, null);
  assert.equal(failed.messageCount, 0);
});

test('an activity without a child file is listed as transcript-missing', () => {
  const missing = codexSubagents.list(PARENT).find((agent) => agent.agentId === MISSING);
  assert.ok(missing);
  assert.equal(missing.transcriptMissing, true);
  assert.equal(missing.tokens, null);
  assert.equal(missing.messageCount, 0);
  assert.equal(missing.status, 'unknown');
  assert.equal(codexSubagents.detail(PARENT, MISSING)?.items.length, 0);
});

test('change routing walks a child thread to its top-level session', () => {
  const childFile = codexTranscriptFile(DONE);
  assert.ok(childFile);
  assert.equal(codexSubagents.ownerOf?.(DONE, childFile), PARENT);
  const parentFile = codexTranscriptFile(PARENT);
  assert.ok(parentFile);
  assert.equal(codexSubagents.ownerOf?.(PARENT, parentFile), null);

  // A grandchild names the intermediate thread; the watcher needs the root.
  const nestedFile = childRollout(NESTED, DONE, { complete: true });
  assert.equal(codexSubagents.ownerOf?.(NESTED, nestedFile), PARENT);
});

test('async change routing resolves the same parent chain without blocking fs', async () => {
  const freshChild = randomUUID();
  const childFile = childRollout(freshChild, PARENT, { complete: true });
  assert.equal(await codexSubagents.ownerOfAsync?.(freshChild, childFile), PARENT);
  const parentFile = codexTranscriptFile(PARENT);
  assert.ok(parentFile);
  assert.equal(await codexSubagents.ownerOfAsync?.(PARENT, parentFile), null);
  // Non-header bytes leave the thread uncached and owned by nobody.
  const incomplete = path.join(dir, 'incomplete-header.jsonl');
  fs.writeFileSync(incomplete, '{"timestamp":"2026-01-02T03:04:05.000Z"');
  assert.equal(await codexSubagents.ownerOfAsync?.(randomUUID(), incomplete), null);
});

test('the index pass marks a child rollout as a subagent, not a session', async () => {
  const childFile = codexTranscriptFile(DONE);
  assert.ok(childFile);
  const parsed = await parseCodexForIndex(childFile, DONE, false);
  assert.ok(parsed);
  assert.equal(parsed.subagent, true);

  const parentFile = codexTranscriptFile(PARENT);
  assert.ok(parentFile);
  const top = await parseCodexForIndex(parentFile, PARENT, false);
  assert.ok(top);
  assert.equal(top.subagent, undefined);
  assert.equal(top.summary.id, PARENT);
});
