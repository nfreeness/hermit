import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Background tasks of a session another app drives. Hermit never sees that
 * client's event stream, so the panel has to be rebuilt from the transcript:
 * the tool result names the task, and the CLI's wake-up row settles it.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-transcript-tasks-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-tasks');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-tasks';

function row(value: Record<string, unknown>): string {
  return `${JSON.stringify({
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function writeSession(name: string, rows: string[]): string {
  const file = path.join(projectDir, `${name}.jsonl`);
  fs.writeFileSync(file, rows.join(''));
  return file;
}

function parse(name: string) {
  return parseSessionFile(path.join(projectDir, `${name}.jsonl`), name, true);
}

interface LaunchOptions {
  name?: string;
  tool?: string;
  input?: Record<string, unknown>;
  result: string;
  startedAt?: string;
}

/** A user prompt, one tool call, and its result. */
function launched(options: LaunchOptions): string[] {
  const name = options.name ?? 'session';
  const startedAt = options.startedAt ?? '2026-01-01T10:00:06.000Z';
  return [
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-u1`,
      promptId: 'p1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'start the dev server' },
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a1`,
      parentUuid: `${name}-u1`,
      timestamp: '2026-01-01T10:00:05.000Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [
          {
            type: 'tool_use',
            id: 'call_bg',
            name: options.tool ?? 'Bash',
            input: options.input ?? { command: 'pnpm dev', description: '启动 dev' },
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r1`,
      parentUuid: `${name}-a1`,
      timestamp: startedAt,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_bg', content: options.result }],
      },
    }),
  ];
}

function notificationText(
  taskId: string,
  status: string,
  extra: { summary?: string; toolUseId?: string } = {},
): string {
  return [
    '<task-notification>',
    `<task-id>${taskId}</task-id>`,
    ...(extra.toolUseId ? [`<tool-use-id>${extra.toolUseId}</tool-use-id>`] : []),
    `<status>${status}</status>`,
    ...(extra.summary ? [`<summary>${extra.summary}</summary>`] : []),
    '</task-notification>',
  ].join('\n');
}

function notification(
  name: string,
  taskId: string,
  status: string,
  extra: {
    summary?: string;
    toolUseId?: string;
    timestamp?: string;
    parent?: string;
  } = {},
): string {
  const timestamp = extra.timestamp ?? '2026-01-01T10:01:00.000Z';
  return row({
    sessionId: name,
    type: 'user',
    uuid: `${name}-n${taskId}-${status}-${timestamp}`,
    // Real notification rows are chained like any other user row.
    parentUuid: extra.parent ?? `${name}-r1`,
    timestamp,
    message: { role: 'user', content: notificationText(taskId, status, extra) },
  });
}

/**
 * The same notification when the task finishes mid-turn: the CLI absorbs the
 * wake-up as a queued command instead of writing a user row.
 */
function queuedNotification(
  name: string,
  taskId: string,
  status: string,
  extra: { summary?: string; timestamp?: string; parent?: string } = {},
): string {
  const timestamp = extra.timestamp ?? '2026-01-01T10:01:00.000Z';
  return row({
    sessionId: name,
    type: 'attachment',
    uuid: `${name}-q-${taskId}-${timestamp}`,
    parentUuid: extra.parent ?? `${name}-r1`,
    timestamp,
    attachment: {
      type: 'queued_command',
      prompt: notificationText(taskId, status, extra),
      source_uuid: `queued-notification-${taskId}`,
      delivery_id: `delivery-${taskId}`,
    },
  });
}

test('a background call shows up while the transcript has not settled it', () => {
  const rows = launched({
    name: 'running',
    result: 'Command running in background with ID: b7x1. Output is being written to: /tmp/tasks/b7x1.output',
  });
  writeSession('running', rows);
  const parsed = parse('running');
  assert.deepEqual(parsed.tasks, [
    {
      taskId: 'b7x1',
      taskType: 'local_bash',
      description: '启动 dev',
      status: 'running',
      toolUseId: 'call_bg',
      startedAt: '2026-01-01T10:00:06.000Z',
      command: 'pnpm dev',
    },
  ]);
});

test('the wake-up row settles the task and keeps it as history', () => {
  const rows = launched({
    name: 'settled',
    result: 'Command running in background with ID: b7x1',
  });
  rows.push(
    notification('settled', 'b7x1', 'completed', {
      summary: 'Background command "pnpm dev" completed (exit code 0)',
      toolUseId: 'call_bg',
    }),
  );
  writeSession('settled', rows);
  const parsed = parse('settled');
  assert.equal(parsed.tasks?.length, 1);
  const [task] = parsed.tasks!;
  assert.equal(task.status, 'completed');
  assert.equal(task.exitCode, 0);
  assert.equal(task.summary, 'Background command "pnpm dev" completed (exit code 0)');
  assert.equal(task.endedAt, '2026-01-01T10:01:00.000Z');
  assert.equal(task.durationMs, 54_000);
  assert.equal(task.toolUseId, 'call_bg');
});

test('a failed task keeps its exit code and error summary', () => {
  const rows = launched({
    name: 'failed',
    result: 'Command running in background with ID: f1',
  });
  rows.push(
    notification('failed', 'f1', 'failed', {
      summary: 'Background command "pnpm dev" failed with exit code 143',
    }),
  );
  writeSession('failed', rows);
  const [task] = parse('failed').tasks!;
  assert.equal(task.status, 'failed');
  assert.equal(task.exitCode, 143);
});

test('killed maps to stopped', () => {
  const rows = launched({ name: 'killed', result: 'Command running in background with ID: k1' });
  rows.push(notification('killed', 'k1', 'killed', { summary: 'Background command was killed' }));
  writeSession('killed', rows);
  assert.equal(parse('killed').tasks![0].status, 'stopped');
});

test('a TaskStop receipt settles the task even without a notification', () => {
  const rows = launched({ name: 'stop-tool', result: 'Command running in background with ID: k1' });
  rows.push(
    row({
      sessionId: 'stop-tool',
      type: 'assistant',
      uuid: 'stop-tool-a2',
      parentUuid: 'stop-tool-r1',
      timestamp: '2026-01-01T10:01:30.000Z',
      message: {
        id: 'm2',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'tool_use', id: 'call_stop', name: 'TaskStop', input: { task_id: 'k1' } }],
      },
    }),
    row({
      sessionId: 'stop-tool',
      type: 'user',
      uuid: 'stop-tool-r2',
      parentUuid: 'stop-tool-a2',
      timestamp: '2026-01-01T10:01:31.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_stop',
            content: JSON.stringify({ message: 'Successfully stopped task: k1', task_id: 'k1' }),
          },
        ],
      },
    }),
  );
  writeSession('stop-tool', rows);
  const [task] = parse('stop-tool').tasks!;
  assert.equal(task.status, 'stopped');
  assert.equal(task.endedAt, '2026-01-01T10:01:31.000Z');
  assert.equal(task.durationMs, 85_000);
});

test('an async agent is recognized from its result, without run_in_background', () => {
  const rows = launched({
    name: 'async-agent',
    tool: 'Task',
    input: { description: '找 bug', subagent_type: 'general-purpose' },
    result: 'Async agent launched successfully.\nagentId: agent_42\nYou will be notified when it finishes.',
  });
  rows.push(
    notification('async-agent', 'agent_42', 'completed', {
      summary: 'Agent "找 bug" completed',
    }),
  );
  writeSession('async-agent', rows);
  const [task] = parse('async-agent').tasks!;
  assert.equal(task.taskId, 'agent_42');
  assert.equal(task.taskType, 'local_agent');
  assert.equal(task.subagentType, 'general-purpose');
  assert.equal(task.description, '找 bug');
  assert.equal(task.status, 'completed');
});

test('a mid-turn notification settles the agent it names', () => {
  // The turn was still running when the agent finished, so the CLI folded the
  // wake-up into it as a queued command. Without settling it here, the agent
  // stayed `running` in the transcript for the rest of the session's life.
  const rows = launched({
    name: 'queued-agent',
    tool: 'Agent',
    input: { description: '审方案', subagent_type: 'general-purpose' },
    result: 'Async agent launched successfully.\nagentId: agent_q1\nYou will be notified when it finishes.',
  });
  rows.push(
    queuedNotification('queued-agent', 'agent_q1', 'completed', {
      summary: 'Agent "审方案" finished',
      timestamp: '2026-01-01T10:01:00.000Z',
    }),
  );
  writeSession('queued-agent', rows);
  const [task] = parse('queued-agent').tasks!;
  assert.equal(task.taskId, 'agent_q1');
  assert.equal(task.taskType, 'local_agent');
  assert.equal(task.status, 'completed');
  assert.equal(task.endedAt, '2026-01-01T10:01:00.000Z');
});

test('a notification delivered twice keeps its first end time', () => {
  // The queued copy carries the real completion; a later standalone wake-up
  // row for the same task must not move the end or stretch the duration.
  const rows = launched({
    name: 'repeat-delivery',
    tool: 'Agent',
    input: { description: 'review', subagent_type: 'general-purpose' },
    result: 'Async agent launched successfully.\nagentId: agent_dup\nYou will be notified when it finishes.',
  });
  rows.push(
    queuedNotification('repeat-delivery', 'agent_dup', 'completed', {
      summary: 'Agent "review" finished',
      timestamp: '2026-01-01T10:01:00.000Z',
    }),
  );
  rows.push(
    notification('repeat-delivery', 'agent_dup', 'completed', {
      summary: 'Agent "review" finished',
      timestamp: '2026-01-01T10:05:00.000Z',
    }),
  );
  writeSession('repeat-delivery', rows);
  const [task] = parse('repeat-delivery').tasks!;
  assert.equal(task.status, 'completed');
  assert.equal(task.endedAt, '2026-01-01T10:01:00.000Z');
  assert.equal(task.durationMs, 54_000);
});

test('a completion after a resume replaces the end time', () => {
  const name = 'resumed-agent';
  const rows = launched({
    name,
    tool: 'Agent',
    input: { description: '继续审', subagent_type: 'general-purpose' },
    result: 'Async agent launched successfully.\nagentId: agent_re',
  });
  rows.push(
    notification(name, 'agent_re', 'completed', {
      summary: 'Agent "继续审" finished',
      timestamp: '2026-01-01T10:01:00.000Z',
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a2`,
      parentUuid: `${name}-nagent_re-completed-2026-01-01T10:01:00.000Z`,
      timestamp: '2026-01-01T10:10:00.000Z',
      message: {
        id: 'm2',
        content: [{ type: 'tool_use', id: 'call_resume', name: 'SendMessage', input: { to: 'agent_re' } }],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r2`,
      parentUuid: `${name}-a2`,
      timestamp: '2026-01-01T10:10:01.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_resume',
            content: '{"success":true,"message":"Resuming agent agent_re","resumedAgentId":"agent_re"}',
          },
        ],
      },
    }),
    notification(name, 'agent_re', 'completed', {
      summary: 'Agent "继续审" finished',
      timestamp: '2026-01-01T10:20:00.000Z',
    }),
  );
  writeSession(name, rows);
  const [task] = parse(name).tasks!;
  assert.equal(task.status, 'completed');
  // The first end was the previous run; the resumed run ended at 10:20.
  assert.equal(task.endedAt, '2026-01-01T10:20:00.000Z');
  assert.equal(task.durationMs, 1_194_000);
});

test('a JSON async launch is recognized too', () => {
  writeSession(
    'json-agent',
    launched({
      name: 'json-agent',
      tool: 'Agent',
      input: { description: 'review' },
      result: '{"status":"async_launched","agentId":"agent_json"}',
    }),
  );
  const [task] = parse('json-agent').tasks!;
  assert.equal(task.taskId, 'agent_json');
  assert.equal(task.taskType, 'local_agent');
  assert.equal(task.status, 'running');
});

test('boilerplate inside ordinary output does not register a task', () => {
  // `cat`ting another transcript, or any output quoting the CLI's wording,
  // must not turn the call into a background task.
  writeSession(
    'quoted',
    launched({
      name: 'quoted',
      result: 'Command output:\nCommand running in background with ID: fake1\n(read from a transcript)',
    }),
  );
  assert.equal(parse('quoted').tasks, undefined);

  writeSession(
    'quoted-agent',
    launched({
      name: 'quoted-agent',
      tool: 'Task',
      input: { description: 'grep output' },
      result: 'found:\n{"status":"async_launched","agentId":"fake2"}',
    }),
  );
  assert.equal(parse('quoted-agent').tasks, undefined);
});

test('one wake-up row settles every task it names', () => {
  const name = 'multi-notify';
  const rows = [
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-u1`,
      promptId: 'p1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'start two' },
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a1`,
      parentUuid: `${name}-u1`,
      timestamp: '2026-01-01T10:00:05.000Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'Bash',
            input: { command: 'a', description: '任务一' },
          },
          {
            type: 'tool_use',
            id: 'call_2',
            name: 'Bash',
            input: { command: 'b', description: '任务二' },
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r1`,
      parentUuid: `${name}-a1`,
      timestamp: '2026-01-01T10:00:06.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'Command running in background with ID: m1t' },
          { type: 'tool_result', tool_use_id: 'call_2', content: 'Command running in background with ID: m2t' },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-n1`,
      parentUuid: `${name}-r1`,
      timestamp: '2026-01-01T10:01:00.000Z',
      message: {
        role: 'user',
        content: [
          '<task-notification>',
          '<task-id>m1t</task-id>',
          '<status>completed</status>',
          '<summary>Background command "a" completed (exit code 0)</summary>',
          '</task-notification>',
          '<task-notification>',
          '<task-id>m2t</task-id>',
          '<status>failed</status>',
          '<summary>Background command "b" failed with exit code 1</summary>',
          '</task-notification>',
        ].join('\n'),
      },
    }),
  ];
  writeSession(name, rows);
  const byId = new Map(parse(name).tasks!.map((task) => [task.taskId, task]));
  assert.equal(byId.get('m1t')?.status, 'completed');
  assert.equal(byId.get('m1t')?.exitCode, 0);
  assert.equal(byId.get('m2t')?.status, 'failed');
  assert.equal(byId.get('m2t')?.exitCode, 1);
});

test('a notification quoted inside a result settles nothing else', () => {
  const name = 'quoted-result';
  const rows = launched({
    name,
    result: 'Command running in background with ID: q1',
  });
  // A second background shell, still running when the first one notifies.
  rows.push(
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a2`,
      parentUuid: `${name}-r1`,
      timestamp: '2026-01-01T10:00:07.000Z',
      message: {
        id: 'm2',
        content: [
          {
            type: 'tool_use',
            id: 'call_2',
            name: 'Bash',
            input: { command: 'b', description: '任务二' },
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r2`,
      parentUuid: `${name}-a2`,
      timestamp: '2026-01-01T10:00:08.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_2',
            content: 'Command running in background with ID: q2',
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-n1`,
      parentUuid: `${name}-r2`,
      timestamp: '2026-01-01T10:01:00.000Z',
      message: {
        role: 'user',
        content: [
          '<task-notification>',
          '<task-id>q1</task-id>',
          '<status>completed</status>',
          '<summary>Background command "a" completed (exit code 0)</summary>',
          '<result>The log I read quoted this wake-up:',
          '<task-notification>',
          '<task-id>q2</task-id>',
          '<status>failed</status>',
          '</task-notification>',
          '</result>',
          '</task-notification>',
        ].join('\n'),
      },
    }),
  );
  writeSession(name, rows);
  const byId = new Map(parse(name).tasks!.map((task) => [task.taskId, task]));
  assert.equal(byId.get('q1')?.status, 'completed');
  // The quoted block is result text, not a second wake-up row.
  assert.equal(byId.get('q2')?.status, 'running');
});

test('a user message that merely quotes a notification stays a prompt', () => {
  const name = 'quoted-notification';
  const rows = launched({
    name,
    result: 'Command running in background with ID: q1',
  });
  rows.push(
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-q1`,
      parentUuid: `${name}-r1`,
      timestamp: '2026-01-01T10:01:00.000Z',
      message: {
        role: 'user',
        content: 'look at this:\n<task-notification>\n<task-id>q1</task-id>\n</task-notification>',
      },
    }),
  );
  writeSession(name, rows);
  const parsed = parse(name);
  // The quoted block must not settle the running task…
  assert.equal(parsed.tasks![0].status, 'running');
  // …and the message is the reader's prompt, not injected context.
  assert.equal(
    parsed.items.some((item) => item.kind === 'user' && item.text.includes('look at this')),
    true,
  );
});

test('repeated notifications stay one idempotent record', () => {
  const rows = launched({ name: 'repeat', result: 'Command running in background with ID: rep1' });
  rows.push(notification('repeat', 'rep1', 'failed', { summary: 'Background command "x" failed' }));
  rows.push(
    notification('repeat', 'rep1', 'failed', {
      summary: 'Background command "x" failed with exit code 2',
      timestamp: '2026-01-01T10:02:00.000Z',
      parent: `repeat-nrep1-failed-2026-01-01T10:01:00.000Z`,
    }),
  );
  writeSession('repeat', rows);
  const tasks = parse('repeat').tasks!;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'failed');
  assert.equal(tasks[0].exitCode, 2);
});

test('a monitor settles as completed when it expires', () => {
  const rows = launched({
    name: 'monitor',
    tool: 'Monitor',
    input: { description: 'watch logs' },
    result: 'Monitor started (task mon_1). It expires in 5m.',
  });
  writeSession('monitor', rows);
  const [task] = parse('monitor').tasks!;
  assert.equal(task.taskType, 'monitor');
  // The expiry is in the past relative to the wall clock.
  assert.equal(task.status, 'completed');
});

test('a shell output exit marker settles the task', () => {
  const output = path.join(stateDir, 'shell.output');
  fs.writeFileSync(output, 'building...\n[exited with code 3]\n');
  writeSession(
    'shell-exit',
    launched({
      name: 'shell-exit',
      result: `Command running in background with ID: ex1\nOutput is being written to: ${output}`,
    }),
  );
  const [task] = parse('shell-exit').tasks!;
  assert.equal(task.status, 'failed');
  assert.equal(task.exitCode, 3);
});

test('an agent output file is not read for the shell exit marker', () => {
  const output = path.join(stateDir, 'agent.output');
  fs.writeFileSync(output, '[exited with code 1]\n');
  writeSession(
    'agent-output',
    launched({
      name: 'agent-output',
      tool: 'Task',
      input: { description: 'bg agent' },
      result: `Async agent launched successfully.\nagentId: agent_bg\nOutput is being written to: ${output}`,
    }),
  );
  const [task] = parse('agent-output').tasks!;
  assert.equal(task.taskType, 'local_agent');
  assert.equal(task.status, 'running');
});

test('a parallel call that lost the chain still reaches the transcript', () => {
  // One API message split into two tool_use rows. Each result is parented to
  // its own call, and the CLI chains the turn through only the result that
  // landed last, leaving the async Agent a sibling of the chain. Dropping it
  // would lose both the chat capsule and the task record.
  const name = 'parallel';
  const rows = [
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-u1`,
      promptId: 'p1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'start both' },
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a1`,
      parentUuid: `${name}-u1`,
      timestamp: '2026-01-01T10:00:05.000Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [
          {
            type: 'tool_use',
            id: 'call_bg',
            name: 'Bash',
            input: { command: 'sleep 30', description: 'shell' },
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a2`,
      parentUuid: `${name}-a1`,
      timestamp: '2026-01-01T10:00:05.100Z',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        content: [
          {
            type: 'tool_use',
            id: 'call_agent',
            name: 'Agent',
            input: { description: 'background agent', subagent_type: 'Explore' },
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r2`,
      parentUuid: `${name}-a2`,
      timestamp: '2026-01-01T10:00:06.000Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_agent',
            content: 'Async agent launched successfully.\nagentId: agent_par',
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'user',
      uuid: `${name}-r1`,
      parentUuid: `${name}-a1`,
      timestamp: '2026-01-01T10:00:06.200Z',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_bg',
            content: 'Command running in background with ID: bg_par',
          },
        ],
      },
    }),
    row({
      sessionId: name,
      type: 'assistant',
      uuid: `${name}-a3`,
      parentUuid: `${name}-r1`,
      timestamp: '2026-01-01T10:00:07.000Z',
      message: {
        id: 'm2',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'started' }],
      },
    }),
  ];
  writeSession(name, rows);
  const parsed = parse(name);
  assert.deepEqual(parsed.tasks!.map((task) => task.taskId).sort(), ['agent_par', 'bg_par']);
  const toolIds = parsed.items
    .filter((item) => item.kind === 'assistant')
    .flatMap((item) => item.blocks)
    .filter((block) => block.kind === 'tool')
    .map((block) => block.id);
  assert.ok(toolIds.includes('call_agent'));
  assert.ok(toolIds.includes('call_bg'));
});
