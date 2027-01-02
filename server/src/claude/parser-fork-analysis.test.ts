import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureParserCache, parseForIndex, parseSessionFileCooperative } from './parser.js';
import { handleInteractiveMessage } from '../transcript/interactive-core.js';
import {
  __forkContentHashCallsForTests,
  __resetForkContentHashCallsForTests,
  summarizeForkFile,
} from './fork-content.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-fork-analysis-'));
test.after(() => {
  configureParserCache({ bytes: 0, transcriptEntries: 0, detailEntries: 0, summaryEntries: 0 });
  fs.rmSync(root, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

let clock = 0;
function base(type: string, uuid: string, parentUuid: string | null, extra: Row = {}): Row {
  clock += 1;
  return {
    type,
    uuid,
    parentUuid,
    sessionId: 'fork-analysis',
    cwd: '/tmp/fork',
    isSidechain: false,
    isMeta: false,
    timestamp: new Date(Date.parse('2026-01-01T10:00:00.000Z') + clock * 1000).toISOString(),
    ...extra,
  };
}

function user(uuid: string, parentUuid: string | null, content: unknown, extra: Row = {}): Row {
  return base('user', uuid, parentUuid, { message: { role: 'user', content }, ...extra });
}

function prompt(uuid: string, parentUuid: string | null, text: string, promptId: string): Row {
  return user(uuid, parentUuid, text, { promptId });
}

function assistant(uuid: string, parentUuid: string | null, content: unknown, extra: Row = {}): Row {
  const message: Row = {
    role: 'assistant',
    model: 'claude-sonnet-5-5',
    content,
    ...((extra.message as Row | undefined) ?? {}),
  };
  const { message: _ignored, ...rest } = extra;
  return base('assistant', uuid, parentUuid, { message, ...rest });
}

function system(uuid: string, parentUuid: string | null, subtype: string, extra: Row = {}): Row {
  return base('system', uuid, parentUuid, { subtype, ...extra });
}

function writeTranscript(name: string, rows: Row[]): string {
  configureParserCache({ bytes: 0, transcriptEntries: 0, detailEntries: 0, summaryEntries: 0 });
  const file = path.join(root, `${name}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function appendRows(file: string, rows: Row[]): void {
  fs.appendFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

async function analysis(file: string, id: string) {
  const parsed = await parseSessionFileCooperative(file, id, true, false, {}, { forkAnalysis: true });
  const result = (parsed as unknown as { forkAnalysis?: import('./parser.js').ForkAnalysis }).forkAnalysis;
  assert.ok(result, 'forkAnalysis present');
  return result!;
}

async function request(message: Row): Promise<any> {
  const messages: Array<Record<string, unknown>> = [];
  await handleInteractiveMessage(
    { type: 'run', id: 1, sessionId: 'fork-analysis', backend: 'claude-code', ...message } as any,
    (value: unknown) => messages.push(value as Record<string, unknown>),
  );
  const result = messages.find((entry) => entry.type === 'result');
  assert.equal(result?.ok, true, `request failed: ${JSON.stringify(result)}`);
  return result?.data;
}

async function plan(
  file: string,
  options: {
    allowFull?: boolean;
    liveTasks?: Array<{ taskId: string; turnId?: string }>;
    forceFull?: boolean;
    sessionId?: string;
  } = {},
): Promise<any> {
  return request({
    kind: 'controlForkPlan',
    file,
    sessionId: options.sessionId ?? 'fork-analysis',
    controlForkPlan: {
      allowFull: options.allowFull ?? false,
      liveTasks: options.liveTasks ?? [],
      forceFull: options.forceFull,
    },
  });
}

function launchToolRow(uuid: string, parent: string | null, toolUseId: string, result: string): Row[] {
  return [
    assistant(
      `${uuid}-call`,
      parent,
      [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'sleep 100', description: 'bg' } }],
      { message: { stop_reason: 'tool_use' } },
    ),
    user(`${uuid}-result`, `${uuid}-call`, [{ type: 'tool_result', tool_use_id: toolUseId, content: result }]),
  ];
}

test('an idle peer message opens its own fork segment like a prompt', async () => {
  const peer = user('p1', 'a1', '<cross-session-message from="other">run tests</cross-session-message>', {
    isMeta: true,
    turnOrigin: 'peer',
    promptId: 'p1',
    origin: { kind: 'peer', from: 'uds:/tmp/other.sock', name: 'other', body: 'run tests' },
  });
  const rows = [
    prompt('u1', null, 'start', 'u1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
    peer,
    assistant('a2', 'p1', [{ type: 'text', text: 'peer reply' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('peer-segment', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments.length, 2);
  const peerSegment = result.segments[1]!;
  assert.equal(peerSegment.turnId, 'p1');
  assert.equal(peerSegment.startsAfterWake, false);
  assert.equal(peerSegment.terminal, true);
  assert.equal(peerSegment.visible, true);
});

test('a completed native turn produces one closed visible segment with its last assistant row', async () => {
  const rows = [
    prompt('u1', null, 'start', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('basic', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments.length, 1);
  const segment = result.segments[0]!;
  assert.equal(segment.segmentId, 'p1#0');
  assert.equal(segment.turnId, 'p1');
  assert.equal(segment.visible, true);
  assert.equal(segment.terminal, true);
  assert.equal(segment.aborted, false);
  assert.equal(segment.shutdown, false);
  assert.equal(segment.contentAfterTerminal, false);
  assert.equal(segment.startsAfterWake, false);
  assert.deepEqual(segment.lastRow, {
    uuid: 'a1',
    line: 1,
    endOffset: segment.lastRow!.endOffset,
    kind: 'assistant',
  });
  assert.equal(segment.runningTaskIds.length, 0);
  assert.equal(result.openSegment, false);
  assert.equal(result.historyTruncated, false);
});

test('terminal requires a native marker and ignores synthetic or pending markers', async () => {
  const cases: Array<{ name: string; rows: Row[]; terminal: boolean }> = [
    {
      name: 'tool-use-stop',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'calling' }], { message: { stop_reason: 'tool_use' } }),
      ],
      terminal: false,
    },
    {
      name: 'synthetic-model',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'synthetic' }], {
          message: { model: '<synthetic>', stop_reason: 'end_turn' },
        }),
      ],
      terminal: false,
    },
    {
      name: 'pending-duration',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'working' }], { message: { stop_reason: 'tool_use' } }),
        system('s1', 'a1', 'turn_duration', { pendingBackgroundAgentCount: 1 }),
      ],
      terminal: false,
    },
    {
      name: 'duration-closes',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'working' }], { message: { stop_reason: 'tool_use' } }),
        system('s1', 'a1', 'turn_duration', { pendingBackgroundAgentCount: 0, pendingWorkflowCount: 0 }),
      ],
      terminal: true,
    },
    {
      name: 'stop-hook-closes',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'working' }], { message: { stop_reason: 'tool_use' } }),
        system('s1', 'a1', 'stop_hook_summary'),
      ],
      terminal: true,
    },
    {
      name: 'content-after-terminal',
      rows: [
        prompt('u1', null, 'go', 'p1'),
        assistant('a1', 'u1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
        assistant('a2', 'a1', [{ type: 'text', text: 'more' }]),
      ],
      terminal: false,
    },
  ];
  for (const item of cases) {
    const file = writeTranscript(`terminal-${item.name}`, item.rows);
    const result = await analysis(file, 'fork-analysis');
    assert.equal(result.segments[0]!.terminal, item.terminal, item.name);
    assert.equal(result.openSegment, !item.terminal, item.name);
    if (item.name === 'content-after-terminal') {
      assert.equal(result.segments[0]!.contentAfterTerminal, true);
      assert.equal(result.segments[0]!.lastRow?.uuid, 'a2');
    }
  }

  // A later native marker closes content that appeared after the first marker.
  const reopened = writeTranscript('terminal-reclosed', [
    prompt('u1', null, 'go', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
    assistant('a2', 'a1', [{ type: 'text', text: 'more' }]),
    assistant('a3', 'a2', [{ type: 'text', text: 'finished' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  const closed = await analysis(reopened, 'fork-analysis');
  assert.equal(closed.segments[0]!.terminal, true);
  assert.equal(closed.segments[0]!.contentAfterTerminal, false);
  assert.equal(closed.segments[0]!.lastRow?.uuid, 'a3');
});

test('aborted and shutdown turns are not selectable, and later completed turns are chosen', async () => {
  const rows = [
    prompt('u1', null, 'first', 'p1'),
    assistant('a1', 'u1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], {
      message: { stop_reason: 'tool_use' },
    }),
    user('i1', 'a1', '[Request interrupted by user]'),
    prompt('u2', 'i1', 'second', 'p2'),
    assistant('a2', 'u2', [{ type: 'text', text: 'second done' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('aborted', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0]!.aborted, true);
  const planned = await plan(file);
  assert.equal(planned.status, 'ok');
  assert.equal(planned.mode, 'last-completed-turn');
  assert.equal(planned.targetTurnId, 'p2');
  assert.equal(planned.targetSegmentId, 'p2#0');
  assert.equal(planned.cutRowUuid, 'a2');

  const shutdownFile = writeTranscript('shutdown', [
    prompt('u1', null, 'run', 'p1'),
    user('i1', 'u1', '[Request interrupted by user]', { interruptedByShutdown: true }),
  ]);
  const shutdown = await analysis(shutdownFile, 'fork-analysis');
  assert.equal(shutdown.segments[0]!.shutdown, true);
  assert.equal((await plan(shutdownFile)).mode, 'none');
});

test('a wake row after a closed segment starts its own segment instead of being swallowed', async () => {
  const rows = [
    prompt('u1', null, 'start task', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'waiting' }], { message: { stop_reason: 'end_turn' } }),
    user(
      'w1',
      'a1',
      '<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>\n</task-notification>',
    ),
    assistant('a2', 'w1', [{ type: 'text', text: 'done after wake' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('wake', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0]!.terminal, true);
  assert.equal(result.segments[1]!.startsAfterWake, true);
  assert.equal(result.segments[1]!.terminal, true);
  assert.equal(result.segments[1]!.turnId, 'p1');
  assert.equal(result.segments[1]!.segmentId, 'p1#1');
  assert.equal(result.segments[1]!.visible, true);
  const planned = await plan(file);
  assert.equal(planned.mode, 'last-completed-turn');
  assert.equal(planned.targetSegmentId, 'p1#1');
  assert.equal(planned.cutRowUuid, 'a2');
});

test('lastRow picks the highest visible parallel tool_result sibling and the cut preserves it', async () => {
  const rows = [
    prompt('u1', null, 'parallel', 'p1'),
    assistant(
      'a1',
      'u1',
      [
        { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/tmp/a' } },
        { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '/tmp/b' } },
      ],
      { message: { stop_reason: 'tool_use' } },
    ),
    user('r-chained', 'a1', [{ type: 'tool_result', tool_use_id: 'c2', content: 'b' }]),
    user('r-sibling', 'a1', [{ type: 'tool_result', tool_use_id: 'c1', content: 'a' }]),
    system('s1', 'r-sibling', 'turn_duration'),
  ];
  const file = writeTranscript('parallel', rows);
  const result = await analysis(file, 'fork-analysis');
  const segment = result.segments[0]!;
  assert.equal(segment.terminal, true);
  assert.equal(segment.lastRow?.uuid, 'r-sibling');
  assert.equal(segment.lastRow?.kind, 'tool_result');

  const planned = await plan(file);
  assert.equal(planned.mode, 'last-completed-turn');
  assert.equal(planned.cutRowUuid, 'r-sibling');
  assert.equal(planned.cutRowLine, 3);
  const buffer = fs.readFileSync(file);
  assert.equal(buffer[planned.cutRowEndOffset - 1], 0x0a);
  const prefix = buffer.subarray(0, planned.cutRowEndOffset);
  assert.ok(prefix.toString().includes('r-sibling'));

  // Verifying a fork that copied the prefix (ending on the sibling row) passes;
  // adding a row or omitting the sibling fails.
  const forkFile = path.join(root, 'parallel-fork.jsonl');
  fs.writeFileSync(forkFile, prefix);
  const exact = await request({
    kind: 'controlForkVerify',
    file: forkFile,
    controlForkVerify: {
      mode: 'last-completed-turn',
      prefixContentDigest: planned.prefixContentDigest,
      prefixRowCount: planned.prefixRowCount,
    },
  });
  assert.deepEqual(exact, { ok: true });
  appendRows(forkFile, [assistant('extra', 'r-sibling', [{ type: 'text', text: 'more' }])]);
  const extra = await request({
    kind: 'controlForkVerify',
    file: forkFile,
    controlForkVerify: {
      mode: 'last-completed-turn',
      prefixContentDigest: planned.prefixContentDigest,
      prefixRowCount: planned.prefixRowCount,
    },
  });
  assert.equal(extra.ok, false);
});

test('question answers use the bare row uuid, not a synthetic item index', async () => {
  const rows = [
    prompt('u1', null, 'ask', 'p1'),
    assistant(
      'a1',
      'u1',
      [
        {
          type: 'tool_use',
          id: 'ask-1',
          name: 'AskUserQuestion',
          input: { questions: [{ question: 'Which?', header: 'Choice', options: [{ label: 'A' }] }] },
        },
      ],
      { message: { stop_reason: 'tool_use' } },
    ),
    user('answer-row', 'a1', [{ type: 'tool_result', tool_use_id: 'ask-1', content: 'User answered: A' }]),
    system('s1', 'answer-row', 'turn_duration'),
  ];
  const file = writeTranscript('question', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments[0]!.lastRow?.uuid, 'answer-row');
  assert.equal(result.segments[0]!.lastRow?.uuid.includes(':'), false);
  const planned = await plan(file);
  assert.equal(planned.cutRowUuid, 'answer-row');
});

test('a foreground turn_duration with a running background task is not closed unless the task is not live', async () => {
  const rows = [
    prompt('u1', null, 'run bg', 'p1'),
    ...launchToolRow('launch', 'u1', 'call-1', 'Command running in background with ID: task-bg'),
    assistant('a2', 'launch-result', [{ type: 'text', text: 'started' }], {
      message: { stop_reason: 'end_turn' },
    }),
  ];
  const file = writeTranscript('p1-1-live', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments[0]!.runningTaskIds.includes('task-bg'), true);
  assert.equal(result.segments[0]!.terminal, true);

  // Scenario 1: parser still running, main reports live -> cannot close or full.
  const index = parseForIndex(file, 'fork-analysis', false);
  assert.equal(
    index.pulse.liveTasks?.some((task) => task.taskId === 'task-bg'),
    true,
  );
  const live = await plan(file, { allowFull: true, liveTasks: index.pulse.liveTasks ?? [] });
  assert.equal(live.mode, 'none');
  assert.equal(live.reason, 'no_completed_turn');

  // Scenario 2: parser tail says done, nothing live -> can close and allow full.
  const notLive = await plan(file, { allowFull: false, liveTasks: [] });
  assert.equal(notLive.mode, 'last-completed-turn');
  assert.equal(notLive.targetTurnId, 'p1');
  const full = await plan(file, { allowFull: true, liveTasks: [] });
  assert.equal(full.mode, 'full');

  // Scenario 3: parser settled via notification -> runningTaskIds cleared, can close/full.
  const settledFile = writeTranscript('p1-1-settled', [
    prompt('u1', null, 'run bg', 'p1'),
    ...launchToolRow('launch', 'u1', 'call-1', 'Command running in background with ID: task-bg'),
    user(
      'w1',
      'launch-result',
      '<task-notification>\n<task-id>task-bg</task-id>\n<status>completed</status>\n</task-notification>',
    ),
    assistant('a2', 'w1', [{ type: 'text', text: 'all done' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  const settled = await analysis(settledFile, 'fork-analysis');
  assert.deepEqual(settled.segments[0]!.runningTaskIds, []);
  const settledIndex = parseForIndex(settledFile, 'fork-analysis', false);
  assert.equal(settledIndex.pulse.liveTasks?.length ?? 0, 0);
  const settledPlan = await plan(settledFile, { allowFull: true, liveTasks: [] });
  assert.equal(settledPlan.mode, 'full');
});

test('task settlement accounts for notifications, queued commands, TaskStop and SendMessage resume', async () => {
  const launch = (parent: string | null) =>
    launchToolRow('launch', parent, 'call-1', 'Command running in background with ID: task-bg');
  const promptRow = prompt('u1', null, 'run', 'p1');

  const notificationFile = writeTranscript('settle-notification', [
    promptRow,
    ...launch('u1'),
    user(
      'w1',
      'launch-result',
      '<task-notification>\n<task-id>task-bg</task-id>\n<status>completed</status>\n</task-notification>',
    ),
    assistant('a2', 'w1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  assert.deepEqual((await analysis(notificationFile, 'fork-analysis')).segments[0]!.runningTaskIds, []);

  const queuedFile = writeTranscript('settle-queued', [
    promptRow,
    ...launch('u1'),
    base('attachment', 'att1', 'launch-result', {
      attachment: {
        type: 'queued_command',
        prompt: '<task-notification><task-id>task-bg</task-id><status>failed</status></task-notification>',
      },
    }),
    assistant('a2', 'att1', [{ type: 'text', text: 'done' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  assert.deepEqual((await analysis(queuedFile, 'fork-analysis')).segments[0]!.runningTaskIds, []);

  const taskStopFile = writeTranscript('settle-taskstop', [
    promptRow,
    ...launch('u1'),
    assistant('stop-call', 'launch-result', [
      { type: 'tool_use', id: 'stop-1', name: 'TaskStop', input: { task_id: 'task-bg' } },
    ]),
    user('stop-result', 'stop-call', [
      { type: 'tool_result', tool_use_id: 'stop-1', content: 'Successfully stopped task-bg' },
    ]),
    assistant('a2', 'stop-result', [{ type: 'text', text: 'stopped' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  assert.deepEqual((await analysis(taskStopFile, 'fork-analysis')).segments[0]!.runningTaskIds, []);

  const failedStopFile = writeTranscript('settle-taskstop-failed', [
    promptRow,
    ...launch('u1'),
    assistant('stop-call', 'launch-result', [
      { type: 'tool_use', id: 'stop-1', name: 'TaskStop', input: { task_id: 'task-bg' } },
    ]),
    user('stop-result', 'stop-call', [
      { type: 'tool_result', tool_use_id: 'stop-1', content: 'not stopped', is_error: true },
    ]),
    assistant('a2', 'stop-result', [{ type: 'text', text: 'still running' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  assert.deepEqual((await analysis(failedStopFile, 'fork-analysis')).segments[0]!.runningTaskIds, ['task-bg']);

  const resumeFile = writeTranscript('settle-resume', [
    promptRow,
    ...launch('u1'),
    user(
      'w1',
      'launch-result',
      '<task-notification><task-id>task-bg</task-id><status>completed</status></task-notification>',
    ),
    assistant('send-call', 'w1', [
      { type: 'tool_use', id: 'send-1', name: 'SendMessage', input: { to: 'task-bg', message: 'continue' } },
    ]),
    user('send-result', 'send-call', [
      { type: 'tool_result', tool_use_id: 'send-1', content: 'Resuming agent task-bg' },
    ]),
    assistant('a2', 'send-result', [{ type: 'text', text: 'running again' }], {
      message: { stop_reason: 'end_turn' },
    }),
  ]);
  const resumed = await analysis(resumeFile, 'fork-analysis');
  assert.equal(resumed.segments[0]!.runningTaskIds.includes('task-bg'), true);
  const resumedPlan = await plan(resumeFile, { liveTasks: [{ taskId: 'task-bg' }] });
  assert.equal(resumedPlan.mode, 'none');
});

test('hidden segments with unresolved tasks block fork even when liveTasks lacks them', async () => {
  const rows = [
    prompt('u1', null, 'hidden task', 'p1'),
    ...launchToolRow('launch', 'u1', 'call-hidden', 'Command running in background with ID: hidden-task'),
    assistant('a1', 'launch-result', [{ type: 'text', text: 'old done' }], { message: { stop_reason: 'end_turn' } }),
    system('boundary', null, 'compact_boundary'),
    prompt('u2', 'boundary', 'visible follow-up', 'p2'),
    assistant('a2', 'u2', [{ type: 'text', text: 'visible done' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('hidden-task', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0]!.visible, false);
  assert.equal(result.segments[1]!.visible, true);
  assert.equal(result.segments[0]!.runningTaskIds.includes('hidden-task'), true);
  assert.equal(result.segments[0]!.lastRow, null);
  assert.equal(result.segments[1]!.terminal, true);

  // The normal index pulse never sees the hidden task; the worker must still fail closed.
  const indexed = parseForIndex(file, 'fork-analysis', false);
  assert.equal(indexed.pulse.liveTasks?.some((task) => task.taskId === 'hidden-task') ?? false, false);
  const planned = await plan(file, { liveTasks: indexed.pulse.liveTasks ?? [], allowFull: true });
  assert.equal(planned.mode, 'none');
  assert.equal(planned.reason, 'live_task_turn_unknown');
});

test('hidden segment without unresolved tasks still lets the later visible turn be selected', async () => {
  const rows = [
    prompt('u1', null, 'old', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'old done' }], { message: { stop_reason: 'end_turn' } }),
    system('boundary', null, 'compact_boundary'),
    prompt('u2', 'boundary', 'new', 'p2'),
    assistant('a2', 'u2', [{ type: 'text', text: 'new done' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('hidden-no-task', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.segments[0]!.visible, false);
  assert.equal(result.segments[1]!.visible, true);
  const planned = await plan(file);
  assert.equal(planned.mode, 'last-completed-turn');
  assert.equal(planned.targetSegmentId, 'p2#0');
  assert.equal(planned.cutRowUuid, 'a2');
});

test('historyTruncated is reported when the file begins after a compaction that dropped history', async () => {
  const rows = [
    system('boundary', null, 'compact_boundary', {
      compactMetadata: { cumulativeDroppedTokens: 1234, messagesSummarized: 5 },
    }),
    prompt('u1', 'boundary', 'continued', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'ok' }], { message: { stop_reason: 'end_turn' } }),
  ];
  const file = writeTranscript('truncated', rows);
  const result = await analysis(file, 'fork-analysis');
  assert.equal(result.historyTruncated, true);
});

test('large prefix checkpoints reuse the hash on post-cut appends and recompute after prefix edits', async () => {
  const rows: Row[] = [
    prompt('u1', null, 'big prompt', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'x'.repeat(2 * 1024 * 1024) }], {
      message: { stop_reason: 'end_turn' },
    }),
  ];
  const file = writeTranscript('checkpoint', rows);
  configureParserCache({
    bytes: 64 * 1024 * 1024,
    transcriptEntries: 8,
    detailEntries: 8,
    summaryEntries: 64,
    compactHardMaxBytes: 64 * 1024 * 1024,
    oversizedCompactBytes: 64 * 1024 * 1024,
  });
  const first = await plan(file, { sessionId: 'checkpoint-session' });
  assert.equal(first.mode, 'last-completed-turn');
  assert.equal(first.cutRowUuid, 'a1');

  // Appending after the cut without closing a newer turn reuses the checkpoint
  // with zero prefix hash calls.
  appendRows(file, [
    prompt('u2', 'a1', 'follow up', 'p2'),
    assistant('a2', 'u2', [{ type: 'tool_use', id: 'call-open', name: 'Read', input: { file_path: '/tmp/open' } }], {
      message: { stop_reason: 'tool_use' },
    }),
  ]);
  __resetForkContentHashCallsForTests();
  const second = await plan(file, { sessionId: 'checkpoint-session' });
  assert.equal(second.mode, 'last-completed-turn');
  assert.equal(second.targetSegmentId, 'p1#0');
  assert.equal(second.cutRowUuid, first.cutRowUuid);
  assert.equal(second.prefixDigest, first.prefixDigest);
  assert.equal(second.prefixContentDigest, first.prefixContentDigest);
  assert.equal(second.prefixRowCount, first.prefixRowCount);
  assert.equal(__forkContentHashCallsForTests(), 0);

  // Changing the prefix invalidates reuse and computes a different digest.
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  const edited = JSON.parse(lines[1]!);
  edited.message.content[0].text = `changed-${edited.message.content[0].text.slice(0, 32)}`;
  lines[1] = JSON.stringify(edited);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  __resetForkContentHashCallsForTests();
  const third = await plan(file, { sessionId: 'checkpoint-session' });
  assert.equal(third.mode, 'last-completed-turn');
  assert.notEqual(third.prefixDigest, first.prefixDigest);
  assert.ok(__forkContentHashCallsForTests() > 0);
  assert.notEqual(third.prefixContentDigest, first.prefixContentDigest);
});

test('compact cache and parseForIndex retain fork analysis without materializing items', async () => {
  const file = writeTranscript('compact-retain', [
    prompt('u1', null, 'cached', 'p1'),
    assistant('a1', 'u1', [{ type: 'text', text: 'cached answer' }], { message: { stop_reason: 'end_turn' } }),
  ]);
  configureParserCache({
    bytes: 1,
    transcriptEntries: 8,
    detailEntries: 8,
    summaryEntries: 64,
    compactHardMaxBytes: 64 * 1024 * 1024,
    oversizedCompactBytes: 64 * 1024 * 1024,
  });
  const compactResult = await parseSessionFileCooperative(
    file,
    'fork-analysis',
    true,
    false,
    {},
    { forkAnalysis: true },
  );
  assert.ok((compactResult as unknown as { forkAnalysis?: unknown }).forkAnalysis);
  assert.equal(compactResult.items.length, 0, 'compact fork path does not materialize items');
  const second = await parseSessionFileCooperative(file, 'fork-analysis', true, false, {}, { forkAnalysis: true });
  assert.ok((second as unknown as { forkAnalysis?: unknown }).forkAnalysis);
  const planned = await plan(file);
  assert.equal(planned.mode, 'last-completed-turn');
  assert.equal(planned.cutRowUuid, 'a1');
  assert.deepEqual(planned, {
    ...planned,
    snapshotKey: `${fs.statSync(file).mtimeMs}:${fs.statSync(file).size}|p1#0`,
  });
  const indexed = parseForIndex(file, 'fork-analysis', false);
  assert.equal(indexed.summary.id, 'fork-analysis');
  const summary = summarizeForkFile(fs.readFileSync(file));
  assert.equal(summary.rowCount, 2);
});
