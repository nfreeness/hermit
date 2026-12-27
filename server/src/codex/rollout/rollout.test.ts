import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import type { Block, Item, SessionSummary } from '@hermit/protocol';
import { renderSessionReferenceContext } from '@hermit/protocol/session-reference';
import { projectIdFor } from '../../claude/project-id.js';
import { replaceSnapshot, resetSnapshot } from '../../read-model/model.js';
import { codexRead } from './transcript.js';
import { codexTranscriptFile, rootReadable, scanCodex as rawScanCodex } from './scan.js';
import { __seedSessionIndexForTests, applyTranscriptScan } from '../../read-model/session-index.js';
import { parseRolloutFileName } from './io.js';
import { parseCodexForIndex, parseCodexIndexOutcome } from './parse.js';
import { foldRollout, readCodexRollout } from './view.js';
import { readRolloutRows, readRolloutRowsAsync, parseRolloutRowsText } from './io.js';
import { selectTailWindow } from '../../transcript/tail-window.js';
import { sessionIdFromRolloutFile } from '../watch.js';
import { refreshCodexNames } from './names.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-rollout-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(dir, 'codex');

test.after(() => {
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  resetSnapshot();
  fs.rmSync(dir, { recursive: true, force: true });
});

const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:06.000Z';
const T2 = '2026-01-02T03:04:07.000Z';
const T3 = '2026-01-02T03:04:08.000Z';
const T8 = '2026-01-02T03:04:13.000Z';

function scanCodex() {
  const scan = rawScanCodex();
  applyTranscriptScan({
    source: 'write-through',
    silent: true,
    result: {
      files: scan.files.map((entry) => ({ ...entry, backend: 'codex' as const })),
      candidates: scan.candidates.map((entry) => ({ ...entry, backend: 'codex' as const })),
      unreadableDirs: scan.unreadableDirs,
      readableBackends: scan.readable ? ['codex'] : [],
    },
  });
  return scan;
}

function seedCodexFile(id: string, file: string): void {
  try {
    const info = fs.statSync(file);
    __seedSessionIndexForTests([{ backend: 'codex', id, file, mtimeMs: info.mtimeMs, size: info.size }]);
  } catch {
    /* the test removed the file */
  }
}

function writeRollout(lines: unknown[], id = randomUUID()): { file: string; id: string } {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  seedCodexFile(id, file);
  return { file, id };
}

/**
 * A replacement rollout the runtime writes when an edit cuts the branch:
 * `rollout-<time>-<threadId>_<fileId>.jsonl`. It references the retained rows
 * through `history_base` instead of copying them.
 */
function writeReplacement(threadId: string, fileId: string, lines: unknown[], mtime: Date): string {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${threadId}_${fileId}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  fs.utimesSync(file, mtime, mtime);
  seedCodexFile(threadId, file);
  return file;
}

function sessionMeta(cwd = '/work/app'): unknown {
  return {
    timestamp: T0,
    type: 'session_meta',
    payload: {
      id: randomUUID(),
      cwd,
      timestamp: T0,
      cli_version: '0.172.0',
      originator: 'cli',
      model_provider: 'provider',
      base_instructions: { text: 'be helpful' },
    },
  };
}

function turnContext(): unknown {
  return {
    timestamp: T1,
    type: 'turn_context',
    payload: {
      turn_id: 'turn-1',
      cwd: '/work/app',
      model: 'gpt-test',
      approval_policy: 'on-request',
      sandbox_policy: { mode: 'workspace-write' },
      collaboration_mode: { settings: { reasoning_effort: 'medium' } },
    },
  };
}

function taskStarted(): unknown {
  return {
    timestamp: T1,
    type: 'event_msg',
    payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1767323046, model_context_window: 200_000 },
  };
}

function taskComplete(): unknown {
  return {
    timestamp: T8,
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done', duration_ms: 1234 },
  };
}

function completed(item: unknown, timestamp: string, turnId = 'turn-1'): unknown {
  return {
    timestamp,
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: 'thread-1', turn_id: turnId, item },
  };
}

const userMessage = { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text: '修复登录 bug' }] };
const agentMessage = { type: 'AgentMessage', id: 'item-agent', text: '好的，我先看一下。' };

function assistantItems(items: Item[]) {
  return items.filter((item): item is Extract<Item, { kind: 'assistant' }> => item.kind === 'assistant');
}

function userItems(items: Item[]) {
  return items.filter((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user');
}

function toolBlocks(blocks: Block[]) {
  return blocks.filter((block): block is Extract<Block, { kind: 'tool' }> => block.kind === 'tool');
}

test('the index parse derives the summary from item_completed rows', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ]);

  const result = await parseCodexForIndex(file, id, false);
  assert.ok(result);
  const summary = result.summary;
  assert.equal(summary.backend, 'codex');
  assert.equal(summary.id, id);
  assert.equal(summary.projectPath, '/work/app');
  assert.equal(summary.projectId, projectIdFor('/work/app'));
  assert.equal(summary.title, '修复登录 bug');
  assert.equal(summary.createdAt, T0);
  assert.equal(summary.updatedAt, T2);
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.model, 'gpt-test');
  assert.equal(summary.permissionMode, 'default');
  assert.equal(summary.costUsd, null);
  assert.equal(summary.size, fs.statSync(file).size);
  assert.equal(summary.preview, '好的，我先看一下。');
  assert.equal(summary.lastTurnId, 'turn-1');
  assert.equal(summary.turnEnded, true);

  assert.equal(result.substantive, true);
  assert.equal(result.units, null);
  assert.equal(result.pulse.messageCount, 2);
  assert.equal(result.pulse.turnEnded, true);
  assert.equal(result.pulse.turnHadContent, true);
  assert.equal(result.pulse.lastActivityAt, T3);
  assert.equal(result.pulse.lastTurnEnd?.at, T8);
  assert.equal(result.pulse.lastTurnEnd?.durationMs, 1234);
  assert.equal(result.pulse.lastTurnEnd?.hadContent, true);
});

test('a goal-first rollout takes its title from the goal and stays listable', async () => {
  // Setting a goal starts the work without writing a user message. The
  // internal context row and the goal event are the only evidence of what the
  // reader asked for; the sidebar must still list the session with that title.
  const context =
    '<codex_internal_context source="user_goal">\nUser set the goal: "运行200秒的ping"\nUser set goal status: "active".\n</codex_internal_context>';
  const { file, id } = writeRollout([
    sessionMeta(),
    {
      timestamp: T1,
      type: 'response_item',
      payload: { type: 'message', id: 'msg-goal', role: 'user', content: [{ type: 'input_text', text: context }] },
    },
    {
      timestamp: T1,
      type: 'event_msg',
      payload: {
        type: 'thread_goal_updated',
        turn_id: 'turn-1',
        goal: { objective: '运行200秒的ping', status: 'active' },
      },
    },
    turnContext(),
    taskStarted(),
    completed(agentMessage, T3),
    taskComplete(),
  ]);

  const result = await parseCodexForIndex(file, id, false);
  assert.ok(result);
  assert.equal(result.summary.title, '运行200秒的ping');
  assert.equal(result.substantive, true);
  // Only a completed goal is a durable transcript fact; an active one stays
  // live state and is re-read from the runtime on the next run.
  assert.equal(result.summary.goal, undefined);

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  assert.equal(detail.summary.title, '运行200秒的ping');
  // The goal context is internal: it is not rendered as a user bubble.
  assert.equal(detail.items.filter((item) => item.kind === 'user').length, 0);
});

test('a completed goal is published with the summary', async () => {
  // The model completes a goal through `tools.update_goal`; its result is the
  // goal object and is the only durable record of the completion. The
  // transcript rebuilds its achieved footer from this.
  const context =
    '<codex_internal_context source="user_goal">\nUser set the goal: "运行200秒的ping"\nUser set goal status: "active".\n</codex_internal_context>';
  const goalResult = JSON.stringify({
    goal: {
      threadId: 'thread-goal',
      objective: '运行200秒的ping',
      status: 'complete',
      tokensUsed: 37149,
      timeUsedSeconds: 334,
      createdAt: 1796608437,
      updatedAt: 1796608829,
    },
    remainingTokens: null,
  });
  const { file, id } = writeRollout([
    sessionMeta(),
    {
      timestamp: T1,
      type: 'response_item',
      payload: { type: 'message', id: 'msg-goal', role: 'user', content: [{ type: 'input_text', text: context }] },
    },
    {
      timestamp: T1,
      type: 'event_msg',
      payload: {
        type: 'thread_goal_updated',
        goal: { objective: '运行200秒的ping', status: 'active', timeUsedSeconds: 0, createdAt: 1796608437 },
      },
    },
    turnContext(),
    taskStarted(),
    completed(agentMessage, T3),
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        call_id: 'call-goal',
        name: 'update_goal',
        namespace: 'goals',
        input: '{}',
      },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'call-goal',
        output: [
          { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'input_text', text: goalResult },
        ],
      },
    },
    // The model keeps talking after the goal tool returned; the completion
    // notice must not split that answer in two.
    completed({ type: 'AgentMessage', id: 'item-final', text: '已完成目标，汇总如下。' }, T3),
    taskComplete(),
  ]);

  const result = await parseCodexForIndex(file, id, false);
  assert.ok(result);
  assert.deepEqual(result.summary.goal, {
    condition: '运行200秒的ping',
    active: false,
    met: true,
    // The runtime's own clock: updatedAt (1796608829) minus 334s used.
    setAt: 1796608495000,
    tokens: 37149,
    durationMs: 334000,
  });

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  assert.deepEqual(detail.summary.goal, result.summary.goal);
  // The completion is a transcript fact inside the turn that was running when
  // the runtime recorded it, but it is that turn's outcome: it sits after the
  // turn's last message instead of splitting the reply where the tool ran.
  const notice = detail.items.find((item) => item.kind === 'notice');
  assert.ok(notice);
  assert.equal(notice.turnId, 'turn-1');
  assert.equal(notice.code, 'goal_met');
  assert.equal(notice.level, 'success');
  assert.equal(notice.detail, '运行200秒的ping');
  assert.equal(detail.items.at(-1), notice);
});

test('a command that completes after its turn ended joins the live turn', async () => {
  // A long-running command started in the interrupted goal turn reports when
  // it finishes, during the resumed turn, but keeps the old turn_id. Rendering
  // it under the closed turn would show that turn's "已取消" header a second
  // time in the middle of the transcript.
  const command = {
    type: 'CommandExecution',
    id: 'item-cmd',
    command: 'ping -c 200 -i 1 8.8.8.8',
    status: 'completed',
    aggregatedOutput: 'ok',
    exitCode: 0,
  };
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(agentMessage, T2),
    {
      timestamp: T2,
      type: 'event_msg',
      payload: { type: 'turn_aborted', turn_id: 'turn-1', reason: 'interrupted', duration_ms: 197973 },
    },
    {
      timestamp: T2,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-2', started_at: 1767323047 },
    },
    completed({ type: 'AgentMessage', id: 'item-agent-2', text: '继续检查' }, T2, 'turn-2'),
    completed(command, T3, 'turn-1'),
    completed({ type: 'AgentMessage', id: 'item-agent-3', text: '统计完成' }, T3, 'turn-2'),
    {
      timestamp: T3,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-2', duration_ms: 143902 },
    },
  ]);

  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  const tool = detail.items.find(
    (item) => item.kind === 'assistant' && item.blocks.some((block) => block.kind === 'tool'),
  );
  assert.ok(tool);
  assert.equal(tool.turnId, 'turn-2');
  assert.equal(detail.turns?.length, 2);
});

test('the goal context alone names a session when the event row is absent', async () => {
  const context =
    '<codex_internal_context source="user_goal">\nUser set the goal: "发布 0.3"\nUser set goal status: "active".\n</codex_internal_context>';
  const { file, id } = writeRollout([
    sessionMeta(),
    {
      timestamp: T1,
      type: 'response_item',
      payload: { type: 'message', id: 'msg-goal', role: 'user', content: [{ type: 'input_text', text: context }] },
    },
    turnContext(),
    taskStarted(),
    completed(agentMessage, T3),
    taskComplete(),
  ]);

  const result = await parseCodexForIndex(file, id, false);
  assert.ok(result);
  assert.equal(result.summary.title, '发布 0.3');
  assert.equal(result.substantive, true);
});

test('collectText produces search units only for user and assistant text', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed({ type: 'Reasoning', id: 'item-think', summary: [{ type: 'summary_text', text: '先定位' }] }, T2),
    completed(
      { type: 'CommandExecution', id: 'item-cmd', command: 'pnpm test', aggregatedOutput: 'ok', exitCode: 0 },
      T3,
    ),
    completed(agentMessage, T3),
  ]);

  const result = await parseCodexForIndex(file, id, true);
  assert.ok(result?.units);
  const units = result.units;
  assert.equal(units.length, 2);
  assert.equal(units[0].role, 'user');
  assert.equal(units[0].text, '修复登录 bug');
  assert.equal(units[1].role, 'assistant');
  assert.equal(units[1].text, '好的，我先看一下。');
});

test('items fold into Hermit blocks, dedupe by id, and turn boundaries carry duration', async () => {
  const reasoning = { type: 'Reasoning', id: 'item-think', summary: [{ type: 'summary_text', text: '先定位入口' }] };
  const command = {
    type: 'CommandExecution',
    id: 'item-cmd',
    command: 'pnpm test',
    cwd: '/work/app',
    status: 'completed',
    aggregatedOutput: 'all green',
    exitCode: 0,
  };
  const fileChange = {
    type: 'FileChange',
    id: 'item-change',
    changes: [
      { path: 'src/login.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b' },
      { path: 'src/login.test.ts', kind: { type: 'add' }, diff: '@@ -0,0 +1 @@\n+test' },
    ],
  };
  const mcp = {
    type: 'McpToolCall',
    id: 'item-mcp',
    server: 'fs',
    tool: 'read',
    arguments: { path: 'x' },
    status: 'completed',
    result: { content: [{ type: 'text', text: 'mcp output' }] },
  };
  const plan = { type: 'Plan', id: 'item-plan', text: '- [x] 定位\n- [ ] 修复' };
  const compaction = { type: 'ContextCompaction', id: 'item-compact' };
  const unknown = { type: 'SomethingNew', id: 'item-unknown', text: 'nope' };

  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(reasoning, T2),
    completed(command, T2),
    completed(fileChange, T3),
    completed(mcp, T3),
    completed(plan, T3),
    completed(compaction, T3),
    completed(unknown, T3),
    // The same source item again: content must not be counted or rendered twice.
    completed(userMessage, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  // One real user row; the repeated id is the same message, not a second one.
  assert.equal(detail.summary.messageCount, 1);

  const users = userItems(detail.items);
  assert.equal(users.length, 1);
  assert.equal(users[0].text, '修复登录 bug');

  const assistants = assistantItems(detail.items);
  // One runtime item is one assistant item: the live stream opens them by the
  // same ids, so folding several ids into one row would make the transcript and
  // the run disagree about identity.
  assert.deepEqual(
    assistants.map((item) => item.id),
    ['item-think', 'item-cmd', 'item-change', 'item-mcp'],
  );
  const blocks = assistants.flatMap((item) => item.blocks);
  assert.equal(assistants[0].blocks.length, 1);
  assert.equal(assistants[0].blocks[0].kind, 'thinking');
  assert.equal(assistants[0].blocks[0].kind === 'thinking' ? assistants[0].blocks[0].text : '', '先定位入口');

  const tools = toolBlocks(blocks);
  // Both files of one edit stay on the edit's own assistant item.
  assert.equal(assistants[2].blocks.length, 2);
  const bash = tools.find((block) => block.name === 'Bash');
  assert.ok(bash);
  assert.deepEqual(bash.input, { command: 'pnpm test', cwd: '/work/app' });
  assert.equal(bash.result, 'all green');
  assert.equal(bash.isError, undefined);

  const edit = tools.find((block) => block.name === 'Edit');
  assert.ok(edit);
  assert.equal((edit.input as Record<string, unknown>).file_path, 'src/login.ts');
  assert.equal(edit.result, '@@ -1 +1 @@\n-a\n+b');

  const mcpBlock = tools.find((block) => block.name === 'mcp__fs__read');
  assert.ok(mcpBlock);
  assert.equal(mcpBlock.result, 'mcp output');

  const planItem = detail.items.find((item): item is Extract<Item, { kind: 'plan' }> => item.kind === 'plan');
  assert.ok(planItem);
  assert.equal(planItem.turnId, 'turn-1');
  assert.equal(planItem.plan.scope, 'codex');
  assert.deepEqual(planItem.plan.items, [
    { content: '定位', status: 'completed' },
    { content: '修复', status: 'pending' },
  ]);

  const compact = detail.items.find((item): item is Extract<Item, { kind: 'compact' }> => item.kind === 'compact');
  assert.ok(compact);
  assert.equal(compact.trigger, 'auto');

  assert.equal(
    detail.items.some((item) => item.id === 'item-unknown'),
    false,
  );

  assert.equal(detail.turns?.length, 1);
  const turn = detail.turns?.[0];
  assert.equal(turn?.id, 'turn-1');
  // No `client_id` in this rollout: the native id is the only id there is.
  assert.equal(turn?.nativeId, undefined);
  assert.equal(turn?.source, 'native');
  assert.equal(turn?.startedAt, new Date(1767323046_000).toISOString());
  assert.equal(turn?.endedAt, T8);
  assert.equal(turn?.durationMs, 1234);
  assert.equal(detail.historyTruncated, undefined);
});

test('the transcript names a turn by the client id the live run broadcasts', async () => {
  const clientId = 'client-turn-1';
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ ...userMessage, client_id: clientId }, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  assert.equal(detail.turns?.length, 1);
  const turn = detail.turns?.[0];
  assert.equal(turn?.id, clientId);
  assert.equal(turn?.nativeId, 'turn-1');
  assert.equal(turn?.durationMs, 1234);
  assert.equal(detail.summary.lastTurnId, clientId);
  // Every row is on the UI turn, so the live tail and the transcript merge
  // instead of rendering the same turn twice while the detail refresh lands.
  for (const item of detail.items) {
    if (item.kind === 'assistant' || item.kind === 'user') assert.equal(item.turnId, clientId);
  }
  // Edit-and-resend still cuts at the runtime's own turn id.
  assert.equal(userItems(detail.items)[0]?.editTurnId, 'turn-1');
  // The row's id is the same one the live seed used, so the bubble survives
  // the detail refresh instead of being remounted at the turn's end.
  assert.equal(userItems(detail.items)[0]?.id, clientId);

  const indexed = await parseCodexForIndex(file, id, false);
  assert.equal(indexed?.pulse.lastTurnEnd?.key, clientId);
});

test('a steered prompt keeps the turn its first client id opened', () => {
  const clientId = 'client-turn-1';
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ ...userMessage, client_id: clientId }, T2),
    completed(agentMessage, T3),
    completed(
      {
        type: 'UserMessage',
        id: 'item-steer',
        client_id: 'steer-client',
        content: [{ type: 'text', text: '再跑测试' }],
      },
      T3,
    ),
    completed({ ...agentMessage, id: 'item-agent-2', text: '收到' }, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  assert.equal(detail.turns?.length, 1);
  assert.equal(detail.turns?.[0].id, clientId);
  const users = userItems(detail.items);
  assert.equal(users.length, 2);
  // Each prompt keeps the id Hermit minted for it, so a steer's live row and
  // its transcript row stay the same item without taking over the turn.
  assert.equal(users[0].id, clientId);
  assert.equal(users[1].id, 'steer-client');
  assert.equal(users[1].turnId, clientId);
  // Only the turn's first prompt can be cut; a steered prompt has no edit point.
  assert.equal(users[1].editTurnId, undefined);
});

test('a file change recorded as a path map keeps every edited file', () => {
  const fileChange = {
    type: 'FileChange',
    id: 'item-change',
    changes: {
      '/work/app/src/login.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b', move_path: null },
      '/work/app/src/login.test.ts': { type: 'add', unified_diff: '@@ -0,0 +1 @@\n+test', move_path: null },
      '/work/app/src/empty.ts': { type: 'update', unified_diff: '', move_path: null },
    },
  };
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(fileChange, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const edit = assistantItems(detail.items).find((item) => item.id === 'item-change');
  assert.ok(edit);
  const tools = toolBlocks(edit.blocks);
  assert.deepEqual(
    tools.map((block) => block.name),
    ['Edit', 'Write', 'Edit'],
  );
  assert.deepEqual(
    tools.map((block) => block.input),
    [
      { file_path: '/work/app/src/login.ts', diff: '@@ -1 +1 @@\n-a\n+b' },
      { file_path: '/work/app/src/login.test.ts', diff: '@@ -0,0 +1 @@\n+test' },
      { file_path: '/work/app/src/empty.ts' },
    ],
  );
  assert.equal(tools[0].result, '@@ -1 +1 @@\n-a\n+b');
});

test('a file without item_completed falls back to response_item rows', async () => {
  const rows = [
    sessionMeta(),
    {
      timestamp: T2,
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the tests' }] },
    },
    {
      timestamp: T2,
      type: 'response_item',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'injected' }] },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'check the suite' }] },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'shell',
        call_id: 'call-1',
        arguments: JSON.stringify({ command: ['bash', '-lc', 'pnpm test'] }),
      },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call-1', output: 'passed' },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'all good' }],
      },
    },
  ];
  const { file, id } = writeRollout(rows);

  const result = await parseCodexForIndex(file, id, true);
  assert.ok(result);
  assert.equal(result.summary.title, 'run the tests');
  assert.equal(result.summary.messageCount, 2);
  assert.equal(result.units?.length, 2);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const bash = assistantItems(detail.items)
    .flatMap((item) => toolBlocks(item.blocks))
    .find((block) => block.name === 'Bash');
  assert.ok(bash);
  assert.deepEqual(bash.input, { command: 'bash -lc pnpm test' });
  assert.equal(bash.result, 'passed');
  // The legacy row family carries the same label as `item_completed`.
  assert.equal(assistantItems(detail.items).at(-1)?.phase, 'final_answer');
});

function responseItem(timestamp: string, payload: unknown): unknown {
  return { timestamp, type: 'response_item', payload };
}

test('two assistant messages in one turn stay two items (item_completed shape)', async () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed({ type: 'Reasoning', id: 'rs-1', summary_text: ['先想第一步'] }, T2),
    completed({ type: 'AgentMessage', id: 'msg-1', text: '第一条回复' }, T2),
    completed({ type: 'Reasoning', id: 'rs-2', summary_text: ['再想第二步'] }, T3),
    completed({ type: 'AgentMessage', id: 'msg-2', text: '第二条回复' }, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const assistants = assistantItems(detail.items);
  // The live stream opens one item per runtime item id; the fold must too, or
  // the second message is appended a second time when the two are merged.
  assert.deepEqual(
    assistants.map((item) => item.id),
    ['rs-1', 'msg-1', 'rs-2', 'msg-2'],
  );
  assert.deepEqual(
    assistants.map((item) => item.turnId),
    ['turn-1', 'turn-1', 'turn-1', 'turn-1'],
  );
  // Thinking and text keep their own blocks, in rollout order, undivided.
  assert.deepEqual(
    assistants.map((item) => item.blocks.map((block) => block.kind)),
    [['thinking'], ['text'], ['thinking'], ['text']],
  );
  assert.equal(assistants[0].blocks[0].kind === 'thinking' ? assistants[0].blocks[0].text : '', '先想第一步');
  assert.equal(assistants[1].blocks[0].kind === 'text' ? assistants[1].blocks[0].text : '', '第一条回复');
  assert.equal(assistants[3].blocks[0].kind === 'text' ? assistants[3].blocks[0].text : '', '第二条回复');
});

test('an assistant message keeps the runtime phase label', () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ type: 'AgentMessage', id: 'msg-note', text: '先说一下进度。', phase: 'commentary' }, T2),
    completed({ type: 'AgentMessage', id: 'msg-answer', text: '已经完成。', phase: 'final_answer' }, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  // The UI folds commentary with the turn's work and keeps the final answer;
  // without the runtime's label both would read as ordinary replies.
  assert.deepEqual(
    assistantItems(detail.items).map((item) => item.phase),
    ['commentary', 'final_answer'],
  );
});

test('an Extension web.search item becomes the live WebSearch tool row', () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ type: 'AgentMessage', id: 'msg-note', text: '我查一下。', phase: 'commentary' }, T2),
    completed(
      {
        type: 'Extension',
        id: 'exec-search-1',
        kind: 'web.search',
        action: { type: 'search', queries: ['yt-dlp issue'] },
        query: 'yt-dlp issue',
        results: [],
      },
      T2,
    ),
    completed({ type: 'AgentMessage', id: 'msg-answer', text: '已经完成。', phase: 'final_answer' }, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const search = assistantItems(detail.items).find((item) => item.id === 'exec-search-1');
  assert.ok(search);
  assert.equal(search.turnId, 'turn-1');
  assert.deepEqual(search.blocks, [
    { kind: 'tool', id: 'exec-search-1', name: 'WebSearch', input: { query: 'yt-dlp issue' } },
  ]);
  // It stays before the closing answer, matching the live stream's order.
  assert.deepEqual(
    assistantItems(detail.items).map((item) => item.id),
    ['msg-note', 'exec-search-1', 'msg-answer'],
  );
});

test('an Extension clock.sleep item becomes the live Sleep tool row', () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(
      {
        type: 'Extension',
        id: 'call-sleep-1',
        kind: 'clock.sleep',
        durationMs: 30000,
      },
      T2,
    ),
    completed({ type: 'AgentMessage', id: 'msg-answer', text: '已经完成。', phase: 'final_answer' }, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const sleep = assistantItems(detail.items).find((item) => item.id === 'call-sleep-1');
  assert.ok(sleep);
  assert.equal(sleep.turnId, 'turn-1');
  assert.deepEqual(sleep.blocks, [{ kind: 'tool', id: 'call-sleep-1', name: 'Sleep', input: { durationMs: 30000 } }]);
  assert.deepEqual(
    assistantItems(detail.items).map((item) => item.id),
    ['call-sleep-1', 'msg-answer'],
  );
});

test('two assistant messages in one turn stay two items (response_item shape)', async () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    responseItem(T2, {
      type: 'message',
      id: 'msg-user',
      role: 'user',
      content: [{ type: 'input_text', text: '第一问' }],
    }),
    responseItem(T2, { type: 'reasoning', id: 'rs-a', summary: [{ type: 'summary_text', text: '思考一' }] }),
    responseItem(T2, {
      type: 'message',
      id: 'msg-a',
      role: 'assistant',
      content: [{ type: 'output_text', text: '回复一' }],
    }),
    responseItem(T3, {
      type: 'message',
      id: 'msg-b',
      role: 'assistant',
      content: [{ type: 'output_text', text: '回复二' }],
    }),
    {
      timestamp: T3,
      type: 'turn_context',
      payload: { turn_id: 'turn-2', cwd: '/work/app', model: 'gpt-test' },
    },
    responseItem(T3, { type: 'reasoning', id: 'rs-b', summary: [{ type: 'summary_text', text: '思考二' }] }),
    responseItem(T3, {
      type: 'message',
      id: 'msg-c',
      role: 'assistant',
      content: [{ type: 'output_text', text: '回复三' }],
    }),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const assistants = assistantItems(detail.items);
  assert.deepEqual(
    assistants.map((item) => item.id),
    ['rs-a', 'msg-a', 'msg-b', 'rs-b', 'msg-c'],
  );
  // The row's own turn boundary decides attribution; without one it is the
  // preceding `turn_context`.
  assert.deepEqual(
    assistants.map((item) => item.turnId),
    ['turn-1', 'turn-1', 'turn-1', 'turn-2', 'turn-2'],
  );
  assert.deepEqual(
    assistants.map((item) => item.blocks.map((block) => block.kind)),
    [['thinking'], ['text'], ['text'], ['thinking'], ['text']],
  );
  assert.equal(assistants[1].blocks[0].kind === 'text' ? assistants[1].blocks[0].text : '', '回复一');
  assert.equal(assistants[2].blocks[0].kind === 'text' ? assistants[2].blocks[0].text : '', '回复二');
  assert.equal(assistants[4].blocks[0].kind === 'text' ? assistants[4].blocks[0].text : '', '回复三');
});

test('an answered question survives a file that also has item_completed rows', async () => {
  const questions = [
    {
      id: 'favorite_color',
      header: '颜色',
      question: '你最喜欢的颜色是哪一个？',
      options: [
        { label: '红', description: '选择红色。' },
        { label: '蓝', description: '选择蓝色。' },
      ],
    },
  ];
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    // The runtime writes the question only as a response item, never as a
    // completed item; the answers come back on the matching output row.
    responseItem(T3, {
      type: 'function_call',
      name: 'request_user_input',
      arguments: JSON.stringify({ questions }),
      call_id: 'call-q1',
    }),
    responseItem(T3, {
      type: 'function_call_output',
      call_id: 'call-q1',
      output: JSON.stringify({ answers: { favorite_color: { answers: ['红'] } } }),
    }),
    completed(agentMessage, T3),
    taskComplete(),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const questionsInDetail = detail.items.filter(
    (item): item is Extract<Item, { kind: 'question' }> => item.kind === 'question',
  );
  assert.equal(questionsInDetail.length, 1);
  const question = questionsInDetail[0];
  assert.equal(question.questions[0].question, '你最喜欢的颜色是哪一个？');
  assert.equal(question.questions[0].header, '颜色');
  assert.deepEqual(
    question.questions[0].options.map((option) => option.label),
    ['红', '蓝'],
  );
  assert.deepEqual(question.answers, { '你最喜欢的颜色是哪一个？': '红' });
  assert.equal(question.turnId, 'turn-1');
  // The question must not also turn into a generic tool row.
  const assistants = assistantItems(detail.items);
  assert.equal(
    assistants.some((item) => item.blocks.some((block) => block.kind === 'tool')),
    false,
  );
});

test('injected user rows never become the title or the message count', async () => {
  const injected = {
    type: 'UserMessage',
    id: 'item-injected',
    content: [{ type: 'text', text: '<environment_context>cwd=/work/app</environment_context>' }],
  };
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    completed(injected, T2),
    completed(userMessage, T2),
    completed(agentMessage, T3),
  ]);

  const result = await parseCodexForIndex(file, id, false);
  assert.ok(result);
  assert.equal(result.summary.title, '修复登录 bug');
  assert.equal(result.summary.messageCount, 2);
  assert.equal(result.pulse.lastActivityAt, T3);
});

test('empty, half-written and unknown rows do not crash the reader', async () => {
  const empty = writeRollout([]);
  assert.equal(await parseCodexForIndex(empty.file, empty.id, false), null);

  const half = writeRollout([]);
  fs.writeFileSync(half.file, '{"timestamp":"2026-01-02T03:04:05.000Z","type":"session_meta"');
  assert.equal(await parseCodexForIndex(half.file, half.id, false), null);

  const mixed = writeRollout([
    sessionMeta(),
    {
      timestamp: T2,
      type: 'event_msg',
      payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'SomethingNew', id: 'x' } },
    },
  ]);
  fs.appendFileSync(mixed.file, '{"broken":\n');
  const result = await parseCodexForIndex(mixed.file, mixed.id, false);
  assert.ok(result);
  assert.equal(result.summary.messageCount, 0);
  assert.equal(result.substantive, false);
  const detail = codexRead.transcript.getSession(mixed.id);
  assert.ok(detail);
  assert.deepEqual(detail.items, []);
});

test('a legacy rollout without session metadata is a deterministic ignored outcome', async () => {
  const legacy = writeRollout([
    { id: 'legacy', timestamp: T0, instructions: null },
    { record_type: 'state' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old prompt' }] },
  ]);
  assert.deepEqual(await parseCodexIndexOutcome(legacy.file, legacy.id, false), { ignored: true });
  // The public detail-facing helper keeps treating it as absent.
  assert.equal(await parseCodexForIndex(legacy.file, legacy.id, false), null);
});

test('scan finds rollout files, ignores other names, and resolves a file by id', () => {
  const first = writeRollout([sessionMeta()]);
  const second = writeRollout([sessionMeta('/work/other')]);
  const day = path.dirname(first.file);
  fs.writeFileSync(path.join(day, 'notes.jsonl'), '{}');

  const scan = scanCodex();
  const ids = scan.files.map((entry) => entry.id);
  assert.ok(ids.includes(first.id));
  assert.ok(ids.includes(second.id));
  assert.equal(ids.length >= 2, true);
  assert.ok(scan.files.every((entry) => entry.file.endsWith('.jsonl')));
  assert.equal(scan.readable, true);
  assert.equal(rootReadable(), true);

  assert.equal(codexTranscriptFile(first.id), first.file);
  assert.equal(codexTranscriptFile('does-not-exist'), null);
});

test('an archived rollout is still scanned and resolved by id', () => {
  const { file, id } = writeRollout([sessionMeta()]);
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions', '2026', '01', '02');
  fs.mkdirSync(archivedDir, { recursive: true });
  const archived = path.join(archivedDir, path.basename(file));
  fs.renameSync(file, archived);

  // The thread moved, it was not deleted: the sidebar and the ledger must keep
  // seeing it.
  const scan = scanCodex();
  assert.ok(scan.files.some((entry) => entry.id === id && entry.file === archived));
  assert.equal(codexTranscriptFile(id), archived);
});

function fullRolloutRows(): unknown[] {
  return [
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ];
}

test('a packed rollout is scanned, indexed and read back', async () => {
  const { file, id } = writeRollout(fullRolloutRows());
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions', '2026', '01', '02');
  fs.mkdirSync(archivedDir, { recursive: true });
  const packed = path.join(archivedDir, `${path.basename(file)}.zst`);
  fs.writeFileSync(packed, zstdCompressSync(fs.readFileSync(file)));
  fs.rmSync(file);

  // Archiving compressed the rollout; it is the same conversation, so scan,
  // index, detail and pulse all read it through the shared decompressor.
  const scan = scanCodex();
  assert.ok(scan.files.some((entry) => entry.id === id && entry.file === packed));
  assert.equal(codexTranscriptFile(id), packed);
  assert.equal(codexRead.transcript.hasSession(id), true);

  const parsed = await parseCodexForIndex(packed, id, true);
  assert.ok(parsed);
  assert.equal(parsed.summary.title, '修复登录 bug');
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.units?.length, 2);
  assert.equal(parsed.pulse.lastTurnEnd?.at, T8);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  assert.equal(userItems(detail.items)[0]?.text, '修复登录 bug');
  assert.equal(assistantItems(detail.items)[0]?.blocks[0]?.kind, 'text');

  const pulse = await codexRead.transcript.readPulse?.(id);
  assert.equal(pulse?.messageCount, 2);
});

test('a plain rollout is preferred over its packed copy', () => {
  const { file, id } = writeRollout(fullRolloutRows());
  fs.writeFileSync(`${file}.zst`, zstdCompressSync(fs.readFileSync(file)));

  // One physical rollout, two names: the live plain file is the source, the
  // archive only stands in for a thread whose plain file is gone.
  const scan = scanCodex();
  assert.ok(scan.files.some((entry) => entry.id === id && entry.file === file));
  assert.equal(codexTranscriptFile(id), file);
});

function packedWithBody(id: string, bodyBytes: number): string {
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions', '2026', '01', '02');
  fs.mkdirSync(archivedDir, { recursive: true });
  const file = path.join(archivedDir, `rollout-2026-01-02T03-04-05-${id}.jsonl.zst`);
  // One enormous middle row: the head holds the meta and the prompt, the tail
  // holds the answer and the turn end, and the row between them is dropped.
  const filler = {
    timestamp: T2,
    type: 'event_msg',
    payload: { type: 'agent_reasoning_delta', delta: 'x'.repeat(bodyBytes) },
  };
  const rows = [
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    filler,
    completed(agentMessage, T3),
    taskComplete(),
  ];
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)));
  return file;
}

test('a packed rollout above the read budget is indexed from head and tail', async () => {
  const id = randomUUID();
  const file = packedWithBody(id, 9 * 1024 * 1024);

  // The archive inflates past the plain read window; the index streams it and
  // keeps both ends, so the thread is listed with its head and tail instead of
  // failing like a whole-file read would.
  assert.ok(scanCodex().files.some((entry) => entry.id === id && entry.file === file));
  const parsed = await parseCodexForIndex(file, id, true);
  assert.ok(parsed);
  assert.equal(parsed.summary.title, '修复登录 bug');
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.pulse.lastTurnEnd?.at, T8);
  assert.equal(parsed.units?.length, 2);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  // A size-bounded read leaves older rows on disk; it does not report deleted history.
  assert.equal(detail.historyTruncated, undefined);
  assert.equal(userItems(detail.items)[0]?.text, '修复登录 bug');
  assert.equal(assistantItems(detail.items)[0]?.blocks[0]?.kind, 'text');
});

test('a packed rollout above the synchronous ceiling is still indexed', async () => {
  const id = randomUUID();
  const file = packedWithBody(id, 65 * 1024 * 1024);

  // Streaming has no ceiling, so even an archive that cannot be inflated for a
  // synchronous detail read keeps its session visible and searchable.
  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(parsed.pulse.lastTurnEnd?.at, T8);
  assert.ok(scanCodex().files.some((entry) => entry.id === id && entry.file === file));

  // Only the on-demand detail read is bounded; it reports absence, not a
  // silently invented history.
  assert.equal(codexRead.transcript.getSession(id), null);
});

test('a damaged packed rollout fails the read instead of becoming rows', async () => {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  const id = randomUUID();
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl.zst`);
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(sessionMeta())}\n`);

  // The name claims zstd but the bytes are plain JSON. The shared reader must
  // reject the file, not fall back to parsing it as text.
  assert.equal(await parseCodexForIndex(file, id, false), null);
  assert.equal(codexRead.transcript.getSession(id), null);
  // Discovery is name-based, so the thread is still listed; the failure is the
  // read's, not silent deletion.
  assert.ok(scanCodex().files.some((entry) => entry.id === id));
});

test('the transcript source lists only codex sessions and reads a detail from the snapshot', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
  ]);
  const otherFile = writeRollout([sessionMeta('/work/claude')]);
  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  const claudeSummary: SessionSummary = {
    id: 'claude-session',
    projectId: projectIdFor('/work/claude'),
    projectPath: '/work/claude',
    title: 'claude',
    createdAt: T0,
    updatedAt: '2026-01-02T04:00:00.000Z',
    messageCount: 3,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  };

  replaceSnapshot({
    sessions: new Map([
      [
        id,
        {
          id,
          backend: 'codex',
          parserVersion: 4,
          file,
          key: '1:1',
          summary: parsed.summary,
          substantive: true,
        },
      ],
      [
        'claude-session',
        {
          id: 'claude-session',
          backend: 'claude-code',
          parserVersion: 2,
          file: otherFile.file,
          key: '1:1',
          summary: claudeSummary,
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set(['/work/app']),
    builtAt: T0,
  });

  const sessions = codexRead.transcript.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, id);
  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  assert.equal(detail.summary.id, id);
  assert.equal(detail.items.length > 0, true);
  // The rollout has no goal row; undefined means "not recorded here", so a
  // refresh keeps the runtime's own goal instead of wiping it.
  assert.equal(await codexRead.transcript.readGoal(id), undefined);
  assert.equal(await codexRead.transcript.readSessionPermissionMode(id), null);
});

test('a user turn with a native skill reads back as the picked sigil, without the reference block', async () => {
  const userTurn = {
    type: 'UserMessage',
    id: 'item-skill-user',
    content: [
      { type: 'skill', name: 'alpha', path: '/skills/alpha/SKILL.md' },
      { type: 'text', text: '做这件事' },
      {
        type: 'text',
        text: renderSessionReferenceContext(
          JSON.stringify([{ sessionId: 'sess-1', label: '另一个会话', unavailable: 'missing' }]),
        ),
      },
    ],
  };
  const { id } = writeRollout([sessionMeta(), turnContext(), completed(userTurn, T2)]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const users = userItems(detail.items);
  assert.equal(users.length, 1);
  // The native item carries no text of its own, so the bubble shows the sigil
  // the user picked. The context block Hermit appended for the referenced
  // session is not the user's words and stays out.
  assert.equal(users[0].text, '/alpha\n做这件事');
});

test('the native thread name overrides the prompt-derived title', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ]);
  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  replaceSnapshot({
    sessions: new Map([
      [
        id,
        {
          id,
          backend: 'codex',
          parserVersion: 4,
          file,
          key: '1:1',
          summary: parsed.summary,
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set(['/work/app']),
    builtAt: T0,
  });

  // The read side only reads the in-memory index snapshot, so establish it
  // from disk first. Without an index entry the prompt-derived title stays.
  const index = path.join(process.env.CODEX_HOME as string, 'session_index.jsonl');
  await refreshCodexNames({ force: true });
  assert.equal(codexRead.transcript.getSession(id)?.summary.title, parsed.summary.title);
  assert.equal(codexRead.transcript.listSessions()[0]?.title, parsed.summary.title);

  // `thread/name/set` only writes this index; the rollout keeps its first
  // prompt. The read side overlays the newest name, so a rename is visible.
  fs.writeFileSync(index, `${JSON.stringify({ id, thread_name: '运行时标题', updated_at: T2 })}\n`);
  await refreshCodexNames({ force: true });
  assert.equal(codexRead.transcript.getSession(id)?.summary.title, '运行时标题');
  assert.equal(codexRead.transcript.listSessions()[0]?.title, '运行时标题');

  fs.appendFileSync(index, `${JSON.stringify({ id, thread_name: '第二次改名', updated_at: T3 })}\n`);
  await refreshCodexNames({ force: true });
  assert.equal(codexRead.transcript.getSession(id)?.summary.title, '第二次改名');
});

test('readPulse returns the rollout turn boundary for the external-turn tracker', async () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ]);
  const pulse = await codexRead.transcript.readPulse?.(id);
  assert.equal(pulse?.messageCount, 2);
  assert.equal(pulse?.turnHadContent, true);
  assert.equal(pulse?.lastTurnEnd?.key, 'turn-1');
  assert.equal(pulse?.lastTurnEnd?.at, T8);
  assert.equal(pulse?.lastTurnEnd?.entrypoint, undefined);
});

function withOrdinal(row: unknown, ordinal: number): unknown {
  return { ...(row as Record<string, unknown>), ordinal };
}

test('a fork opens with the source history behind history_base', async () => {
  // The source: one complete turn, then a row past the cut that the fork must
  // not inherit.
  const base = writeRollout([
    withOrdinal(sessionMeta(), 0),
    withOrdinal(turnContext(), 1),
    withOrdinal(taskStarted(), 2),
    withOrdinal(completed(userMessage, T2), 3),
    withOrdinal(completed(agentMessage, T3), 4),
    withOrdinal(taskComplete(), 5),
    withOrdinal(completed({ type: 'AgentMessage', id: 'after-cut', text: '不该出现在分叉里' }, T8), 6),
  ]);

  // The runtime writes only the fork's own rows; the copied history is
  // referenced by thread id and cut ordinal.
  const fork = writeRollout([
    withOrdinal(
      {
        timestamp: T8,
        type: 'session_meta',
        payload: {
          id: randomUUID(),
          cwd: '/work/app',
          timestamp: T8,
          history_base: { thread_id: base.id, end_ordinal_exclusive: 6 },
          forked_from_id: base.id,
        },
      },
      6,
    ),
    withOrdinal(
      { timestamp: T8, type: 'turn_context', payload: { turn_id: 'turn-2', cwd: '/work/app', model: 'gpt-test' } },
      7,
    ),
    withOrdinal(
      {
        timestamp: T8,
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2', started_at: 1767323046 },
      },
      8,
    ),
    withOrdinal(
      completed(
        { type: 'UserMessage', id: 'fork-user', content: [{ type: 'text', text: '分叉后的新问题' }] },
        T8,
        'turn-2',
      ),
      9,
    ),
  ]);

  const detail = codexRead.transcript.getSession(fork.id);
  assert.ok(detail);
  const texts = detail.items.flatMap((item) => {
    if (item.kind === 'user') return [item.text];
    if (item.kind === 'assistant') {
      return item.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : []));
    }
    return [];
  });
  assert.deepEqual(texts, ['修复登录 bug', '好的，我先看一下。', '分叉后的新问题']);
  // The inherited history is the fork's own conversation: the title comes from
  // the source prompt, not from the fork's first new row.
  assert.equal(detail.summary.title, '修复登录 bug');
  assert.equal(detail.summary.messageCount, 3);
  assert.equal(
    detail.items.some((item) => item.id === 'after-cut'),
    false,
  );
});

test('a fork cut by byte offset inherits the source rows before the cut', async () => {
  const base = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    taskComplete(),
  ]);
  // The fallback shape names a byte cut instead of an ordinal; the cut lands
  // after the assistant reply and before the source's task_complete.
  const lines = fs.readFileSync(base.file, 'utf8').split('\n');
  const endByteOffset = Buffer.byteLength(`${lines.slice(0, 5).join('\n')}\n`);
  const fork = writeRollout([
    {
      timestamp: T8,
      type: 'session_meta',
      payload: {
        id: randomUUID(),
        cwd: '/work/app',
        timestamp: T8,
        history_base: { thread_id: base.id, end_byte_offset: endByteOffset },
      },
    },
    completed(
      { type: 'UserMessage', id: 'fork-user', content: [{ type: 'text', text: '分叉后的新问题' }] },
      T8,
      'turn-2',
    ),
  ]);

  const detail = codexRead.transcript.getSession(fork.id);
  assert.ok(detail);
  const texts = detail.items.flatMap((item) => {
    if (item.kind === 'user') return [item.text];
    if (item.kind === 'assistant') {
      return item.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : []));
    }
    return [];
  });
  assert.deepEqual(texts, ['修复登录 bug', '好的，我先看一下。', '分叉后的新问题']);
});

test('the durable compacted row is the boundary, without a duplicate item', async () => {
  const { id } = writeRollout([
    withOrdinal(sessionMeta(), 0),
    withOrdinal(turnContext(), 1),
    withOrdinal(taskStarted(), 2),
    withOrdinal(completed(userMessage, T2), 3),
    withOrdinal(completed({ type: 'AgentMessage', id: 'msg-1', text: 'ok' }, T2), 4),
    withOrdinal({ timestamp: T2, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }, 5),
    withOrdinal(
      {
        timestamp: T2,
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'turn-2', started_at: 1767323046 },
      },
      6,
    ),
    withOrdinal({ timestamp: T2, type: 'compacted', payload: { message: '' } }, 7),
    withOrdinal(completed({ type: 'ContextCompaction', id: 'item-compact' }, T2, 'turn-2'), 8),
    withOrdinal({ timestamp: T2, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }, 9),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const compacts = detail.items.filter((item): item is Extract<Item, { kind: 'compact' }> => item.kind === 'compact');
  assert.equal(compacts.length, 1);
  assert.equal(compacts[0].id, 'compact:7');
  assert.equal(compacts[0].turnId, 'turn-2');
  assert.equal(compacts[0].trigger, 'auto');
});

test('a markdown plan keeps its text and counts only real steps', () => {
  const plan = {
    type: 'Plan',
    id: 'item-plan-md',
    text: '# 修复计划\n1. 定位入口\n2. 修改实现\n- 补充测试',
  };
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(plan, T2),
    { timestamp: T3, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const item = detail.items.find((entry): entry is Extract<Item, { kind: 'plan' }> => entry.kind === 'plan');
  assert.ok(item);
  // The heading is a title, not a step; list markers are not part of the step.
  assert.deepEqual(
    item.plan.items.map((step) => step.content),
    ['定位入口', '修改实现', '补充测试'],
  );
  // The runtime's own text goes to plan approval unchanged.
  assert.equal(item.plan.markdown, '# 修复计划\n1. 定位入口\n2. 修改实现\n- 补充测试');
});

test('a replacement rollout keeps the thread id in its name', () => {
  const threadId = randomUUID();
  const fileId = randomUUID();
  assert.deepEqual(parseRolloutFileName(`rollout-2026-01-02T03-04-05-${threadId}.jsonl`), {
    threadId,
    fileId: null,
    packed: false,
  });
  assert.deepEqual(parseRolloutFileName(`rollout-2026-01-02T03-04-05-${threadId}_${fileId}.jsonl`), {
    threadId,
    fileId,
    packed: false,
  });
  assert.equal(parseRolloutFileName('notes.jsonl'), null);
});

test('a packed rollout keeps the thread id in its name and is reported by the watcher', () => {
  const threadId = randomUUID();
  const fileId = randomUUID();
  assert.deepEqual(parseRolloutFileName(`rollout-2026-01-02T03-04-05-${threadId}.jsonl.zst`), {
    threadId,
    fileId: null,
    packed: true,
  });
  assert.equal(sessionIdFromRolloutFile(`2026/01/02/rollout-2026-01-02T03-04-05-${threadId}.jsonl.zst`), threadId);
  assert.equal(
    sessionIdFromRolloutFile(`2026/01/02/rollout-2026-01-02T03-04-05-${threadId}_${fileId}.jsonl.zst`),
    threadId,
  );
});

test('an edited prompt reads the replacement and a revert chain reads the kept prefix', () => {
  const threadId = randomUUID();
  const fileId1 = randomUUID();
  const fileId2 = randomUUID();
  const now = Date.now();

  // The original: three finished turns, the last one later cut by an edit.
  const original = writeRollout(
    [
      withOrdinal(sessionMeta(), 0),
      withOrdinal(turnContext(), 1),
      withOrdinal(
        completed({ type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'c-one' }] }, T2, 'turn-1'),
        2,
      ),
      withOrdinal(completed({ type: 'AgentMessage', id: 'a1', text: 'a-one' }, T2, 'turn-1'), 3),
      withOrdinal({ timestamp: T2, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }, 4),
      withOrdinal({ timestamp: T3, type: 'turn_context', payload: { turn_id: 'turn-2', cwd: '/work/app' } }, 5),
      withOrdinal(
        completed({ type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'c-two' }] }, T3, 'turn-2'),
        6,
      ),
      withOrdinal(completed({ type: 'AgentMessage', id: 'a2', text: 'a-two' }, T3, 'turn-2'), 7),
      withOrdinal({ timestamp: T3, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }, 8),
      withOrdinal({ timestamp: T8, type: 'turn_context', payload: { turn_id: 'turn-3', cwd: '/work/app' } }, 9),
      withOrdinal(
        completed({ type: 'UserMessage', id: 'u3', content: [{ type: 'text', text: 'c-three' }] }, T8, 'turn-3'),
        10,
      ),
      withOrdinal(completed({ type: 'AgentMessage', id: 'a3', text: 'a-three' }, T8, 'turn-3'), 11),
      withOrdinal({ timestamp: T8, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-3' } }, 12),
    ],
    threadId,
  );
  fs.utimesSync(original.file, new Date(now - 3000), new Date(now - 3000));

  // First cut: keep everything before turn-3, add the edited prompt.
  const replacement1 = writeReplacement(
    threadId,
    fileId1,
    [
      withOrdinal(
        {
          timestamp: T8,
          type: 'session_meta',
          payload: {
            id: threadId,
            cwd: '/work/app',
            timestamp: T8,
            history_base: { thread_id: threadId, end_ordinal_exclusive: 9 },
          },
        },
        9,
      ),
      withOrdinal({ timestamp: T8, type: 'turn_context', payload: { turn_id: 'turn-4', cwd: '/work/app' } }, 10),
      withOrdinal(
        completed({ type: 'UserMessage', id: 'u4', content: [{ type: 'text', text: 'c-four' }] }, T8, 'turn-4'),
        11,
      ),
      withOrdinal(completed({ type: 'AgentMessage', id: 'a4', text: 'a-four' }, T8, 'turn-4'), 12),
      withOrdinal({ timestamp: T8, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-4' } }, 13),
    ],
    new Date(now - 2000),
  );

  // Second cut: the runtime names the *file* it retained from, not the thread.
  const replacement2 = writeReplacement(
    threadId,
    fileId2,
    [
      withOrdinal(
        {
          timestamp: T8,
          type: 'session_meta',
          payload: {
            id: threadId,
            cwd: '/work/app',
            timestamp: T8,
            history_base: { thread_id: fileId1, end_ordinal_exclusive: 10 },
          },
        },
        10,
      ),
      withOrdinal({ timestamp: T8, type: 'turn_context', payload: { turn_id: 'turn-5', cwd: '/work/app' } }, 11),
      withOrdinal(
        completed({ type: 'UserMessage', id: 'u6', content: [{ type: 'text', text: 'c-six' }] }, T8, 'turn-5'),
        12,
      ),
      withOrdinal(completed({ type: 'AgentMessage', id: 'a6', text: 'a-six' }, T8, 'turn-5'), 13),
      withOrdinal({ timestamp: T8, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-5' } }, 14),
    ],
    new Date(now),
  );

  // The thread's current file is the newest replacement, not the original.
  const scan = scanCodex();
  assert.equal(scan.files.find((entry) => entry.id === threadId)?.file, replacement2);
  assert.equal(codexTranscriptFile(threadId), replacement2);

  const detail = codexRead.transcript.getSession(threadId);
  assert.ok(detail);
  const texts = detail.items.flatMap((item) => {
    if (item.kind === 'user') return [item.text];
    if (item.kind === 'assistant') {
      return item.blocks.flatMap((block) => (block.kind === 'text' ? [block.text] : []));
    }
    return [];
  });
  // The kept prefix comes from the original through two history bases; the cut
  // turns never reappear.
  assert.deepEqual(texts, ['c-one', 'a-one', 'c-two', 'a-two', 'c-six', 'a-six']);

  const users = userItems(detail.items);
  assert.deepEqual(
    users.map((item) => [item.text, item.editTurnId]),
    [
      ['c-one', 'turn-1'],
      ['c-two', 'turn-2'],
      ['c-six', 'turn-5'],
    ],
  );
  assert.equal(
    (detail.turns ?? []).some((turn) => turn.id === 'turn-3' || turn.id === 'turn-4'),
    false,
  );
  // The first replacement still exists; only the current file moved.
  assert.equal(fs.existsSync(replacement1), true);
});

test('a revert chain whose files share an mtime still resolves its head', () => {
  const threadId = randomUUID();
  const fileId1 = randomUUID();
  const fileId2 = randomUUID();
  const sameTime = new Date('2026-01-02T03:04:05.000Z');

  // Copied or restored corpora need not preserve mtimes, so the branch must be
  // decided by `history_base` links rather than by which file looks newest.
  const original = writeRollout([withOrdinal(sessionMeta(), 0)], threadId);
  fs.utimesSync(original.file, sameTime, sameTime);
  writeReplacement(
    threadId,
    fileId1,
    [
      {
        timestamp: T2,
        type: 'session_meta',
        payload: { id: threadId, timestamp: T2, history_base: { thread_id: threadId } },
      },
    ],
    sameTime,
  );
  const replacement2 = writeReplacement(
    threadId,
    fileId2,
    [
      {
        timestamp: T3,
        type: 'session_meta',
        payload: { id: threadId, timestamp: T3, history_base: { thread_id: fileId1 } },
      },
    ],
    sameTime,
  );

  const scan = scanCodex();
  assert.equal(scan.files.find((entry) => entry.id === threadId)?.file, replacement2);
  assert.equal(codexTranscriptFile(threadId), replacement2);
});

test('a first-prompt edit without a history link still leaves the original behind', () => {
  const threadId = randomUUID();
  const fileId1 = randomUUID();
  const fileId2 = randomUUID();
  const now = Date.now();

  // Editing the first prompt writes a replacement with no `history_base`. A
  // copied corpus can also leave the original looking newest, so mtime alone
  // must not bring the cut branch back.
  const original = writeRollout(
    [
      sessionMeta(),
      completed({ type: 'UserMessage', id: 'u-old', content: [{ type: 'text', text: 'old prompt' }] }, T2),
    ],
    threadId,
  );
  fs.utimesSync(original.file, new Date(now), new Date(now));
  writeReplacement(
    threadId,
    fileId1,
    [{ timestamp: T2, type: 'session_meta', payload: { id: threadId, timestamp: T2, cwd: '/work/app' } }],
    new Date(now - 3000),
  );
  const replacement2 = writeReplacement(
    threadId,
    fileId2,
    [
      {
        timestamp: T3,
        type: 'session_meta',
        payload: { id: threadId, timestamp: T3, cwd: '/work/app', history_base: { thread_id: fileId1 } },
      },
    ],
    new Date(now - 1000),
  );

  const scan = scanCodex();
  assert.equal(scan.files.find((entry) => entry.id === threadId)?.file, replacement2);
  assert.equal(codexTranscriptFile(threadId), replacement2);
});

test('unlinked replacement heads are ordered by session time, not mtime', () => {
  const threadId = randomUUID();
  const fileId1 = randomUUID();
  const fileId2 = randomUUID();
  const now = Date.now();

  const original = writeRollout([sessionMeta()], threadId);
  fs.utimesSync(original.file, new Date(now), new Date(now));
  // Both replacements lost their links in this corpus; the later header time
  // is the branch, even though the other file was copied more recently.
  writeReplacement(
    threadId,
    fileId1,
    [{ timestamp: T2, type: 'session_meta', payload: { id: threadId, timestamp: T2, cwd: '/work/app' } }],
    new Date(now + 1000),
  );
  const replacement2 = writeReplacement(
    threadId,
    fileId2,
    [{ timestamp: T8, type: 'session_meta', payload: { id: threadId, timestamp: T8, cwd: '/work/app' } }],
    new Date(now - 1000),
  );

  const scan = scanCodex();
  assert.equal(scan.files.find((entry) => entry.id === threadId)?.file, replacement2);
  assert.equal(codexTranscriptFile(threadId), replacement2);
});

test('only the first user message of a turn carries the edit cut point', () => {
  const { id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ type: 'UserMessage', id: 'u-first', content: [{ type: 'text', text: '先做这个' }] }, T2),
    completed({ type: 'UserMessage', id: 'u-steer', content: [{ type: 'text', text: '顺便问一下' }] }, T3),
  ]);

  const detail = codexRead.transcript.getSession(id);
  assert.ok(detail);
  const users = userItems(detail.items);
  // A steer joins the same turn; it cannot be cut alone, so no edit button.
  assert.deepEqual(
    users.map((item) => [item.text, item.turnId, item.editTurnId]),
    [
      ['先做这个', 'turn-1', 'turn-1'],
      ['顺便问一下', 'turn-1', undefined],
    ],
  );
});

function completedGoalResult(objective: string, status = 'complete'): string {
  return JSON.stringify({
    goal: {
      threadId: 'thread-1',
      objective,
      status,
      tokensUsed: 50,
      timeUsedSeconds: 3,
      createdAt: 1796608437,
      updatedAt: 1796608440,
    },
  });
}

test('a function_call_output string JSON from goals.update_goal completes the goal', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call-fn-goal',
        name: 'update_goal',
        namespace: 'goals',
        arguments: '{}',
      },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call-fn-goal',
        output: completedGoalResult('完成目标'),
      },
    },
    taskComplete(),
  ]);
  const result = await parseCodexForIndex(file, id, false);
  assert.equal(result?.summary.goal?.condition, '完成目标');
  assert.equal(result?.summary.goal?.met, true);
  const detail = readCodexRollout(file, id);
  const notices = detail?.items.filter((item) => item.kind === 'notice' && item.code === 'goal_met') ?? [];
  assert.equal(notices.length, 1);
});

test('unrelated tool output with a goal-shaped JSON is ignored', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    completed(userMessage, T2),
    {
      timestamp: T3,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'call-other', name: 'read_file', arguments: '{}' },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'call-other', output: completedGoalResult('不该识别') },
    },
    // An old array output with no preceding call row is not guessed either.
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'call-missing',
        output: [{ type: 'input_text', text: completedGoalResult('无调用行') }],
      },
    },
    taskComplete(),
  ]);
  const result = await parseCodexForIndex(file, id, false);
  assert.equal(result?.summary.goal, undefined);
  const detail = readCodexRollout(file, id);
  assert.equal(
    detail?.items.some((item) => item.kind === 'notice' && item.code === 'goal_met'),
    false,
  );
});

test('a legacy tools.update_goal call name is accepted and duplicate results notify once', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(userMessage, T2),
    completed(agentMessage, T3),
    {
      timestamp: T3,
      type: 'response_item',
      payload: { type: 'function_call', call_id: 'call-legacy', name: 'tools.update_goal', arguments: '{}' },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call-legacy',
        output: completedGoalResult('旧名目标'),
      },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call-legacy',
        output: completedGoalResult('旧名目标'),
      },
    },
    taskComplete(),
  ]);
  const result = await parseCodexForIndex(file, id, false);
  assert.equal(result?.summary.goal?.condition, '旧名目标');
  const detail = readCodexRollout(file, id);
  assert.equal(detail?.items.filter((item) => item.kind === 'notice' && item.code === 'goal_met').length, 1);
});

test('an unknown goal status in tool output is ignored', async () => {
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'call-bad-status',
        name: 'update_goal',
        namespace: 'goals',
        arguments: '{}',
      },
    },
    {
      timestamp: T3,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call-bad-status',
        output: completedGoalResult('无效状态', 'failed'),
      },
    },
  ]);
  const result = await parseCodexForIndex(file, id, false);
  assert.equal(result?.summary.goal, undefined);
});

function ctxRow(turnId: string): unknown {
  return { timestamp: T0, type: 'turn_context', payload: { turn_id: turnId, cwd: '/work/app', model: 'gpt-test' } };
}

function itemCompleted(item: unknown, turnId: string, timestamp = T2): unknown {
  return { timestamp, type: 'event_msg', payload: { type: 'item_completed', turn_id: turnId, item } };
}

function userItem(id: string, text: string, clientId?: string): unknown {
  return {
    type: 'UserMessage',
    id,
    ...(clientId ? { client_id: clientId } : {}),
    content: [{ type: 'text', text }],
  };
}

function assistantItem(id: string, text: string): unknown {
  return { type: 'AgentMessage', id, text };
}

function foldCodexRows(rows: unknown[], truncated: boolean, gaps?: number[]): ReturnType<typeof foldRollout> {
  const parsed = parseRolloutRowsText(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return foldRollout(parsed, truncated, {
    items: false,
    wantTail: true,
    ...(gaps ? { gaps } : {}),
  });
}

test('a ring-trimmed Codex opening prompt with a client alias is rejected even when the steered user remains', () => {
  const rows: unknown[] = [
    sessionMeta(),
    ctxRow('turn-1'),
    itemCompleted(userItem('open-native', 'open', 'C1'), 'turn-1'),
  ];
  for (let i = 0; i < 1510; i += 1) {
    rows.push(itemCompleted(assistantItem(`fill-${i}`, `filler ${i}`), `fill-turn-${i}`));
  }
  rows.push(itemCompleted(userItem('steer-native', 'steer text', 'steer-client'), 'turn-1'));
  const fold = foldCodexRows(rows, false);
  assert.ok(fold.tail);
  if (!fold.tail) return;
  assert.equal(fold.tail.ringTruncated, true);
  assert.equal(fold.tail.droppedTurnIds.has('C1'), true);
  assert.equal(fold.tail.droppedTurnIds.has('turn-1'), false, 'evidence is normalised to final ids');
  assert.equal(fold.tail.items.at(-1)?.id, 'steer-client');
  const window = selectTailWindow(fold.tail);
  assert.equal(window.ok, false);
  if (!window.ok) {
    assert.equal(window.reason, 'incomplete');
    assert.equal(window.detail, 'latest-turn-cut');
  }
});

test('a ring-trimmed Codex history keeps the newest opening prompt and certifies', () => {
  const rows: unknown[] = [sessionMeta(), ctxRow('turn-0'), itemCompleted(userItem('open-0', 'first', 'C0'), 'turn-0')];
  for (let i = 0; i < 1510; i += 1) {
    rows.push(itemCompleted(assistantItem(`fill-${i}`, `filler ${i}`), `fill-turn-${i}`));
  }
  rows.push(ctxRow('turn-1'));
  rows.push(itemCompleted(userItem('open-1', 'newest prompt', 'C1'), 'turn-1'));
  rows.push(itemCompleted(assistantItem('latest-answer', 'latest answer'), 'turn-1'));
  const fold = foldCodexRows(rows, false);
  assert.ok(fold.tail);
  if (!fold.tail) return;
  assert.equal(fold.tail.ringTruncated, true);
  assert.equal(fold.tail.droppedTurnIds.has('C0'), true);
  assert.equal(fold.tail.droppedTurnIds.has('C1'), false);
  const window = selectTailWindow(fold.tail);
  assert.equal(window.ok, true);
  if (window.ok) {
    assert.deepEqual(
      window.selection.items.slice(-2).map((item) => item.id),
      ['C1', 'latest-answer'],
    );
    assert.equal(window.selection.start > 0, true);
  }
});

test('finalize ring trimming records evidence after client-id alias rewriting pushes bytes over 8 MiB', () => {
  const hugeClientId = 'C'.repeat(100 * 1024);
  const rows: unknown[] = [
    sessionMeta(),
    ctxRow('turn-1'),
    itemCompleted(userItem('open-native', 'open', hugeClientId), 'turn-1'),
  ];
  for (let i = 0; i < 100; i += 1) {
    rows.push(itemCompleted(assistantItem(`answer-${i}`, `short ${i}`), 'turn-1'));
  }
  const fold = foldCodexRows(rows, false);
  assert.ok(fold.tail);
  if (!fold.tail) return;
  assert.equal(fold.tail.ringTruncated, true);
  assert.equal(fold.tail.droppedVisibleUser, true);
  assert.equal(fold.tail.droppedTurnIds.has(hugeClientId), true);
  assert.ok(fold.tail.items.length < 101);
  const window = selectTailWindow(fold.tail);
  assert.equal(window.ok, false);
  if (!window.ok) assert.equal(window.detail, 'latest-turn-cut');
});

test('Codex head+tail gaps prove the newest turn only with a matching context and opening after the last gap', () => {
  // Latest context, opening and answer all come after the gap: proven.
  const rows: unknown[] = [
    sessionMeta(),
    itemCompleted(assistantItem('old-answer', 'old'), 'turn-0'),
    ctxRow('turn-2'),
    itemCompleted(userItem('open-2', 'newest', 'C2'), 'turn-2'),
    itemCompleted(assistantItem('answer-2', 'newest answer'), 'turn-2'),
  ];
  const proven = foldCodexRows(rows, true, [2]);
  assert.ok(proven.tail);
  if (!proven.tail) return;
  assert.equal(proven.tail.untrackedTruncation, false);
  assert.equal(proven.tail.ringTruncated, true);
  const provenWindow = selectTailWindow(proven.tail);
  assert.equal(provenWindow.ok, true);
  if (provenWindow.ok) {
    assert.deepEqual(
      provenWindow.selection.items.slice(-2).map((item) => item.id),
      ['C2', 'answer-2'],
    );
  }

  // Multiple gaps are fine while the last gap stays before the newest turn.
  const multiProven = foldCodexRows(rows, true, [1, 2]);
  assert.ok(multiProven.tail);
  if (multiProven.tail) assert.equal(multiProven.tail.untrackedTruncation, false);

  // A gap inside the newest turn (after its context and opening) cannot be proven.
  const cutRows = rows.slice(0, 4);
  const cut = foldCodexRows(cutRows, true, [3]);
  assert.ok(cut.tail);
  if (!cut.tail) return;
  assert.equal(cut.tail.untrackedTruncation, true);
  const cutWindow = selectTailWindow(cut.tail);
  assert.equal(cutWindow.ok, false);
  if (!cutWindow.ok) {
    assert.equal(cutWindow.reason, 'incomplete');
    assert.equal(cutWindow.detail, 'unproven-truncation');
  }

  // A later gap after the newest turn boundary also fails closed.
  const lateGapRows: unknown[] = [
    sessionMeta(),
    ctxRow('turn-2'),
    itemCompleted(userItem('open-2', 'newest', 'C2'), 'turn-2'),
    itemCompleted(assistantItem('answer-2', 'answer'), 'turn-2'),
    itemCompleted(assistantItem('trailing', 'after gap'), 'turn-2'),
  ];
  const lateGap = foldCodexRows(lateGapRows, true, [1, 4]);
  assert.ok(lateGap.tail);
  if (lateGap.tail) assert.equal(lateGap.tail.untrackedTruncation, true);
});

test('a gap that swallows the newest turn context and opening is not vacuously proven by a remaining steered user', () => {
  const variants: Array<{ name: string; rows: unknown[] }> = [
    {
      name: 'client-id alias',
      rows: [
        sessionMeta(),
        itemCompleted(assistantItem('filler', 'old'), 'old-turn'),
        itemCompleted(userItem('steer-native', 'steer', 'C-steer'), 'turn-2'),
      ],
    },
    {
      name: 'payload turn id',
      rows: [
        sessionMeta(),
        itemCompleted(assistantItem('filler', 'old'), 'old-turn'),
        itemCompleted(userItem('steer', 'steer'), 'turn-2'),
      ],
    },
    {
      name: 'legacy without turn context or turn id',
      rows: [
        sessionMeta(),
        itemCompleted(assistantItem('filler', 'old'), ''),
        {
          timestamp: T2,
          type: 'event_msg',
          payload: { type: 'item_completed', item: userItem('steer', 'steer') },
        },
      ],
    },
  ];
  for (const variant of variants) {
    const fold = foldCodexRows(variant.rows, true, [2]);
    assert.ok(fold.tail, variant.name);
    if (!fold.tail) continue;
    assert.equal(fold.tail.untrackedTruncation, true, variant.name);
    const window = selectTailWindow(fold.tail);
    assert.equal(window.ok, false, variant.name);
    if (!window.ok) assert.equal(window.detail, 'unproven-truncation', variant.name);
  }
});

test('Codex gaps fail closed when malformed and stay inert when empty', () => {
  const rows: unknown[] = [
    sessionMeta(),
    itemCompleted(assistantItem('old-answer', 'old'), 'turn-0'),
    ctxRow('turn-2'),
    itemCompleted(userItem('open-2', 'newest', 'C2'), 'turn-2'),
    itemCompleted(assistantItem('answer-2', 'newest answer'), 'turn-2'),
  ];
  for (const gaps of [[Number.NaN], [-1], [0.5], [rows.length + 1]]) {
    const fold = foldCodexRows(rows, true, gaps);
    assert.ok(fold.tail);
    if (fold.tail) assert.equal(fold.tail.untrackedTruncation, true, `gaps=${String(gaps[0])}`);
  }

  // A bounded slice passes no gaps even though it is truncated: no proof runs.
  const bounded = foldCodexRows(rows, true);
  assert.ok(bounded.tail);
  if (bounded.tail) {
    assert.equal(bounded.tail.untrackedTruncation, false);
    assert.equal(bounded.tail.ringTruncated, true);
    assert.equal(selectTailWindow(bounded.tail).ok, true);
  }
});

test('plain and packed rollouts above the read budget report matching head+tail gaps across sync and async reads', async () => {
  const lines: unknown[] = [sessionMeta(), ctxRow('turn-1'), itemCompleted(userItem('open', 'open', 'C1'), 'turn-1')];
  for (let i = 0; i < 4600; i += 1) {
    lines.push(itemCompleted(assistantItem(`m${i}`, `${i}:${'x'.repeat(2048)}`), 'turn-1', T3));
  }
  const content = `${lines.map((row) => JSON.stringify(row)).join('\n')}\n`;
  assert.ok(Buffer.byteLength(content) > 8 * 1024 * 1024);
  const plain = path.join(dir, `plain-gaps-${randomUUID()}.jsonl`);
  fs.writeFileSync(plain, content);
  const packed = path.join(dir, `packed-gaps-${randomUUID()}.jsonl.zst`);
  fs.writeFileSync(packed, zstdCompressSync(Buffer.from(content)));

  const plainSync = readRolloutRows(plain);
  const plainAsync = await readRolloutRowsAsync(plain);
  const packedSync = readRolloutRows(packed);
  const packedAsync = await readRolloutRowsAsync(packed);
  for (const read of [plainSync, packedSync, packedAsync]) {
    assert.equal(read.truncated, true);
    assert.ok(read.gaps.length > 0, 'truncated reads always carry a gap');
    assert.ok(read.rows.length > read.gaps[0]!);
  }
  assert.deepEqual(plainSync.gaps, plainAsync.gaps);
  assert.deepEqual(plainSync.rows, plainAsync.rows);
  assert.deepEqual(packedSync.gaps, plainSync.gaps);
  assert.deepEqual(packedSync.rows, plainSync.rows);
  assert.deepEqual(packedAsync.gaps, plainSync.gaps);
  assert.deepEqual(packedAsync.rows, plainSync.rows);
  let previous = -1;
  for (const gap of plainSync.gaps) {
    assert.ok(Number.isInteger(gap) && gap >= 0 && gap <= plainSync.rows.length);
    assert.ok(gap > previous);
    previous = gap;
  }
});

test('a fork remaps inherited gaps after filtering and offsets its own gaps after inherited rows', async () => {
  // A >8 MiB source whose head holds session_meta plus many ordinal rows.
  const baseId = randomUUID();
  const baseLines: unknown[] = [];
  baseLines.push(withOrdinal(sessionMeta(), 0));
  baseLines.push(withOrdinal(turnContext(), 1));
  for (let i = 2; i < 3600; i += 1) {
    baseLines.push(withOrdinal(completed(assistantItem(`base-${i}`, `${i}:${'b'.repeat(2800)}`), T3), i));
  }
  const base = writeRollout(baseLines, baseId);
  const baseRead = readRolloutRows(base.file);
  assert.equal(baseRead.truncated, true);
  assert.ok(baseRead.gaps.length > 0);
  const baseGap = baseRead.gaps[0]!;
  const cutoff = 20;
  const keep = (row: (typeof baseRead.rows)[number]) => {
    if (row.type === 'session_meta') return false;
    const ordinal = typeof row.ordinal === 'number' ? row.ordinal : undefined;
    return ordinal === undefined ? true : ordinal < cutoff;
  };
  const expectedInheritedGap = baseRead.rows.slice(0, baseGap).filter(keep).length;
  const expectedInheritedRows = baseRead.rows.filter(keep).length;

  const fork = writeRollout([
    {
      timestamp: T8,
      type: 'session_meta',
      payload: {
        id: randomUUID(),
        cwd: '/work/app',
        timestamp: T8,
        history_base: { thread_id: baseId, end_ordinal_exclusive: cutoff },
      },
    },
    completed(assistantItem('fork-own', 'fork own answer'), T8, 'turn-fork'),
  ]);
  const forkRead = readRolloutRows(fork.file);
  const forkAsync = await readRolloutRowsAsync(fork.file);
  assert.deepEqual(forkRead.gaps, [expectedInheritedGap]);
  assert.deepEqual(forkAsync.gaps, forkRead.gaps);
  assert.equal(forkRead.rows.slice(0, -1).filter(keep).length, expectedInheritedRows);
  assert.equal(forkRead.rows.at(-1)?.type, 'event_msg');
  assert.ok(forkRead.rows.length >= expectedInheritedRows);

  // A fork file that is itself truncated offsets its own gap after inherited rows.
  const ownBaseId = randomUUID();
  const ownBase = writeRollout(
    [
      sessionMeta(),
      turnContext(),
      completed(userMessage, T2),
      completed(assistantItem('base-answer', 'base answer'), T3),
    ],
    ownBaseId,
  );
  const inheritedFromBase = readRolloutRows(ownBase.file).rows.filter((row) => row.type !== 'session_meta');
  const ownLines: unknown[] = [
    {
      timestamp: T0,
      type: 'session_meta',
      payload: {
        id: randomUUID(),
        cwd: '/work/app',
        timestamp: T0,
        history_base: { thread_id: ownBaseId, end_ordinal_exclusive: 100 },
      },
    },
    ctxRow('turn-own'),
    itemCompleted(userItem('own-open', 'own open', 'C-own'), 'turn-own'),
  ];
  for (let i = 0; i < 4600; i += 1) {
    ownLines.push(itemCompleted(assistantItem(`own-${i}`, `${i}:${'o'.repeat(2048)}`), 'turn-own', T3));
  }
  const ownFork = writeRollout(ownLines, randomUUID());
  const ownRefLines: unknown[] = ownLines.map((row, index) =>
    index === 0
      ? {
          timestamp: T0,
          type: 'session_meta',
          payload: { id: randomUUID(), cwd: '/work/app', timestamp: T0 },
        }
      : row,
  );
  const ownRefPath = path.join(dir, `own-ref-${randomUUID()}.jsonl`);
  fs.writeFileSync(ownRefPath, `${ownRefLines.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const ownRef = readRolloutRows(ownRefPath);
  assert.equal(ownRef.truncated, true);
  assert.ok(ownRef.gaps.length > 0);
  const merged = readRolloutRows(ownFork.file);
  const expectedRows = [...inheritedFromBase, ...ownRef.rows];
  assert.equal(merged.truncated, true);
  assert.equal(merged.rows.length, expectedRows.length);
  // The fork's own session_meta carries history_base; every other row is identical.
  for (let i = 0; i < expectedRows.length; i += 1) {
    if (i === inheritedFromBase.length) {
      assert.equal(merged.rows[i]?.type, 'session_meta');
      continue;
    }
    assert.deepEqual(merged.rows[i], expectedRows[i]);
  }
  assert.deepEqual(
    merged.gaps,
    ownRef.gaps.map((gap) => gap + inheritedFromBase.length),
  );
});

test('Codex user messages filter reference envelopes from strings and text parts', async () => {
  const envelope = renderSessionReferenceContext('{"entries":[{"secret":"SECRET_CODEX_REF"}]}');
  const stringTurn = {
    type: 'UserMessage',
    id: 'item-ref-string',
    content: `看下这个会话\n${envelope}`,
  };
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed(stringTurn, T2),
    taskComplete(),
  ]);
  const parsed = await parseCodexForIndex(file, id, false);
  assert.ok(parsed);
  assert.equal(parsed.summary.title, '看下这个会话');
  assert.ok(!JSON.stringify(parsed).includes('SECRET_CODEX_REF'));
  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  assert.equal(detail.summary.title, '看下这个会话');
  const users = userItems(detail.items);
  assert.equal(users[0]?.text, '看下这个会话');
  assert.ok(!JSON.stringify(detail).includes('SECRET_CODEX_REF'));

  const blockTurn = {
    type: 'UserMessage',
    id: 'item-ref-blocks',
    content: [
      { type: 'text', text: `看下块\n${envelope}` },
      { type: 'text', text: envelope },
      { type: 'text', text: '补充' },
    ],
  };
  const blocks = writeRollout([sessionMeta(), turnContext(), taskStarted(), completed(blockTurn, T2), taskComplete()]);
  const blocksDetail = readCodexRollout(blocks.file, blocks.id);
  assert.ok(blocksDetail);
  assert.equal(userItems(blocksDetail.items)[0]?.text, '看下块\n补充');
  assert.ok(blocksDetail.summary.preview?.includes('看下块'));
  assert.ok(!JSON.stringify(blocksDetail).includes('SECRET_CODEX_REF'));
  const blocksSummary = await parseCodexForIndex(blocks.file, blocks.id, false);
  assert.ok(blocksSummary);
  assert.ok(!JSON.stringify(blocksSummary).includes('SECRET_CODEX_REF'));
  assert.ok(blocksSummary.summary.title.includes('看下块'));
});

test('a Codex user turn containing only a reference envelope does not title or leak', async () => {
  const envelope = renderSessionReferenceContext('{"entries":[{"secret":"SECRET_ONLY_REF"}]}');
  const { file, id } = writeRollout([
    sessionMeta(),
    turnContext(),
    taskStarted(),
    completed({ type: 'UserMessage', id: 'item-ref-only', content: envelope }, T2),
    completed({ type: 'UserMessage', id: 'item-real', content: '真实问题' }, T3),
    taskComplete(),
  ]);
  const detail = readCodexRollout(file, id);
  assert.ok(detail);
  assert.equal(detail.summary.title, '真实问题');
  assert.deepEqual(
    userItems(detail.items).map((item) => item.text),
    ['真实问题'],
  );
  assert.ok(!JSON.stringify(detail).includes('SECRET_ONLY_REF'));
});
