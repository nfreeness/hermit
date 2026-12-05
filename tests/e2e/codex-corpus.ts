import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Deterministic Codex rollout for the e2e suite.
 *
 * The suite must not read the developer's `~/.codex`: a machine without the
 * runtime would skip every Codex assertion, and a machine with one would make
 * the transcript depend on whatever the reader happened to run. This module
 * writes the one shape the specs name — a finished turn with a command and an
 * answered `request_user_input` — into the sandbox and points `CODEX_HOME` at
 * it, the same way `corpus.ts` does for Claude transcripts.
 *
 * Fixed ids are part of the contract: the spec deep-links to the session and
 * appends the second turn to the file named here.
 */

export const CODEX_SESSION_IDS = {
  main: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
} as const;

/** Text the spec asserts on; changing one is changing the corpus contract. */
export const CODEX_MARKERS = {
  title: '检查 Codex 读侧',
  firstAnswer: '先读一遍 rollout，再给出结论。',
  question: '遇到阻塞时先做哪一步？',
  answer: '先复现',
  command: 'rg -n request_user_input server/src',
  toolOutput: 'checked 3 files',
  planSteps: ['复现提问折叠', '核对回合归属', '输出回归结论'],
  closing: '第一轮结束。',
  secondPrompt: '继续第二轮',
  secondAnswer: '第二轮回答已经写入。',
} as const;

const MODEL = 'gpt-5.1-codex';
const T1 = '2026-11-22T09:00:00.000Z';
const T2 = '2026-11-22T09:00:01.000Z';
const T3 = '2026-11-22T09:00:02.000Z';
const T4 = '2026-11-22T09:00:03.000Z';
const T5 = '2026-11-22T09:00:04.000Z';
const T6 = '2026-11-22T09:00:05.000Z';
const T6B = '2026-11-22T09:00:05.500Z';
const T7 = '2026-11-22T09:00:06.000Z';
const T8 = '2026-11-22T09:00:07.000Z';
const T9 = '2026-11-22T09:05:00.000Z';
const T10 = '2026-11-22T09:05:01.000Z';
const T11 = '2026-11-22T09:05:02.000Z';

type Row = Record<string, unknown>;

/** The sandbox's Codex root; the server reads it through `CODEX_HOME`. */
export function codexHomeFor(sandboxDir: string): string {
  return path.join(sandboxDir, 'codex');
}

/** `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`, the layout the reader walks. */
export function codexRolloutFile(codexHome: string, id: string = CODEX_SESSION_IDS.main): string {
  return path.join(codexHome, 'sessions', '2026', '11', '22', `rollout-2026-11-22T09-00-00-${id}.jsonl`);
}

function completed(item: Row, timestamp: string, turnId: string): Row {
  return {
    timestamp,
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: CODEX_SESSION_IDS.main, turn_id: turnId, item },
  };
}

function responseItem(payload: Row, timestamp: string): Row {
  return { timestamp, type: 'response_item', payload };
}

function write(file: string, rows: Row[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

export function writeCodexCorpus(options: { codexHome: string; repoRoot: string }): void {
  const { codexHome, repoRoot } = options;
  const questions = [
    {
      id: 'next_step',
      header: '下一步',
      question: CODEX_MARKERS.question,
      options: [
        { label: CODEX_MARKERS.answer, description: '先把问题缩小到一条命令。' },
        { label: '先查日志', description: '从最近的错误开始。' },
      ],
    },
  ];
  write(codexRolloutFile(codexHome), [
    {
      timestamp: T1,
      type: 'session_meta',
      payload: {
        id: CODEX_SESSION_IDS.main,
        cwd: repoRoot,
        timestamp: T1,
        cli_version: '0.172.0',
        originator: 'cli',
        model_provider: 'openai',
      },
    },
    {
      timestamp: T2,
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: repoRoot,
        model: MODEL,
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
        collaboration_mode: { settings: { reasoning_effort: 'medium' } },
      },
    },
    {
      timestamp: T2,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: Math.floor(Date.parse(T2) / 1000) },
    },
    completed(
      { type: 'UserMessage', id: 'item-user-1', content: [{ type: 'text', text: CODEX_MARKERS.title }] },
      T2,
      'turn-1',
    ),
    // The runtime writes the ask as a plain function call, never mirrored into
    // `item_completed`; the output carries the answer by question id.
    responseItem(
      {
        type: 'function_call',
        name: 'request_user_input',
        arguments: JSON.stringify({ questions }),
        call_id: 'call-question-1',
      },
      T3,
    ),
    responseItem(
      {
        type: 'function_call_output',
        call_id: 'call-question-1',
        output: JSON.stringify({ answers: { next_step: { answers: [CODEX_MARKERS.answer] } } }),
      },
      T4,
    ),
    completed({ type: 'AgentMessage', id: 'item-agent-1', text: CODEX_MARKERS.firstAnswer }, T5, 'turn-1'),
    completed(
      {
        type: 'CommandExecution',
        id: 'item-cmd-1',
        command: CODEX_MARKERS.command,
        aggregatedOutput: CODEX_MARKERS.toolOutput,
        exitCode: 0,
        status: 'completed',
      },
      T6,
      'turn-1',
    ),
    // The runtime's structured plan, the only shape the client handoff reads.
    completed(
      { type: 'plan', id: 'item-plan-1', text: CODEX_MARKERS.planSteps.map((step) => `- ${step}`).join('\n') },
      T6B,
      'turn-1',
    ),
    completed({ type: 'AgentMessage', id: 'item-agent-2', text: CODEX_MARKERS.closing }, T7, 'turn-1'),
    {
      timestamp: T8,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', duration_ms: 1_500 },
    },
  ]);
}

/**
 * Append the next finished turn the way a live runtime would.
 *
 * The spec opens the session first, then calls this: the server's rollout
 * watcher must pick the write up and merge it into the transcript on screen
 * without repeating the rows already read.
 */
export function appendCodexSecondTurn(options: { codexHome: string; cwd: string }): void {
  const { codexHome, cwd } = options;
  const rows: Row[] = [
    {
      timestamp: T9,
      type: 'turn_context',
      payload: {
        turn_id: 'turn-2',
        cwd,
        model: MODEL,
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
      },
    },
    {
      timestamp: T9,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-2', started_at: Math.floor(Date.parse(T9) / 1000) },
    },
    completed(
      { type: 'UserMessage', id: 'item-user-2', content: [{ type: 'text', text: CODEX_MARKERS.secondPrompt }] },
      T9,
      'turn-2',
    ),
    completed({ type: 'AgentMessage', id: 'item-agent-3', text: CODEX_MARKERS.secondAnswer }, T10, 'turn-2'),
    {
      timestamp: T11,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-2', duration_ms: 800 },
    },
  ];
  appendFileSync(codexRolloutFile(codexHome), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}
