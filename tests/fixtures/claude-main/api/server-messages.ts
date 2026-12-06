// Representative server→client messages as `main` (e034cdf) emitted them.
//
// This is a type-level compatibility fixture: the literals were transcribed
// from `packages/protocol` on the baseline revision, and the `satisfies`
// below makes a widened/renamed/required field on this branch fail
// `pnpm typecheck`. Runtime coverage only checks that each payload stays
// JSON-serializable; the shapes themselves are guarded at compile time.
import type { ServerMsg } from '@hermit/protocol';

export const MAIN_SERVER_MESSAGES = [
  {
    type: 'user_item',
    runId: 'run-baseline',
    item: {
      kind: 'user',
      id: 'u1',
      timestamp: '2026-01-05T09:00:01.000Z',
      text: '请检查构建配置。',
      turnId: 'u1',
    },
    turnStartedAt: '2026-01-05T09:00:01.000Z',
  },
  {
    type: 'assistant_started',
    runId: 'run-baseline',
    itemId: 'msg_1',
    timestamp: '2026-01-05T09:00:02.000Z',
    turnId: 'u1',
  },
  {
    type: 'block_started',
    runId: 'run-baseline',
    itemId: 'msg_1',
    blockId: 'msg_1-text-0',
    block: { kind: 'text', text: '' },
  },
  {
    type: 'block_delta',
    runId: 'run-baseline',
    itemId: 'msg_1',
    blockId: 'msg_1-text-0',
    channel: 'text',
    text: '构建脚本是 vite build。',
  },
  {
    type: 'tool_result',
    runId: 'run-baseline',
    itemId: 'msg_1',
    blockId: 'tool_1',
    result: 'Build succeeded in 4.2s',
    isError: false,
  },
  {
    type: 'permission_request',
    runId: 'run-baseline',
    requestId: 'permission_1',
    toolName: 'Bash',
    toolUseId: 'tool_2',
    input: { command: 'pnpm -C web build' },
    canPersistAllow: true,
  },
  {
    type: 'question_resolved',
    requestId: 'question_1',
    runId: 'run-baseline',
    answers: { 选择分支: 'main' },
    annotations: { 选择分支: { preview: 'main', notes: '默认分支' } },
  },
  {
    type: 'notice',
    runId: 'run-baseline',
    item: {
      kind: 'notice',
      id: 'info-1',
      timestamp: '2026-01-05T09:00:03.000Z',
      text: 'Hook feedback: tests failed',
      level: 'warning',
    },
  },
  {
    type: 'session_init',
    runId: 'run-baseline',
    sessionId: '11111111-2222-4333-8444-555555555555',
    cwd: '/home/fixture/project-alpha',
    model: 'claude-sonnet-4-5',
    permissionMode: 'default',
  },
  {
    type: 'run_status',
    runId: 'run-baseline',
    sessionId: '11111111-2222-4333-8444-555555555555',
    state: 'running',
    model: 'claude-sonnet-4-5',
  },
  {
    type: 'queue_state',
    state: { sessionId: '11111111-2222-4333-8444-555555555555', items: [], paused: false },
  },
  {
    type: 'session_attention',
    sessionId: '11111111-2222-4333-8444-555555555555',
    kind: 'done',
    reason: 'external-turn-end',
    key: 'external-turn:11111111:u1',
    durationMs: 42000,
  },
  {
    type: 'turn_end',
    runId: 'run-baseline',
    sessionId: '11111111-2222-4333-8444-555555555555',
    costUsd: 0.0123,
    durationMs: 42000,
  },
  {
    type: 'turn_pause',
    runId: 'run-baseline',
    sessionId: '11111111-2222-4333-8444-555555555555',
    backgroundTasks: 1,
  },
  {
    type: 'error',
    runId: 'run-baseline',
    sessionId: '11111111-2222-4333-8444-555555555555',
    message: 'The run was rejected.',
    code: 'session_busy',
    rejected: true,
  },
  { type: 'sessions_changed', revision: 7, ids: ['11111111-2222-4333-8444-555555555555'] },
  { type: 'subagents_changed', sessionId: '11111111-2222-4333-8444-555555555555' },
  { type: 'preferences_changed', preferences: {} },
  { type: 'ping', t: 0 },
] satisfies ServerMsg[];
