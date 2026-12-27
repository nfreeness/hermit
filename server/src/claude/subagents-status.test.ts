import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-subagent-status-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-status');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { listSubagents, sessionResumeTimes, sessionResumeTimesAsync } = await import('./subagents.js');
// Transcript files resolve through the harness registry, as at server boot.
await import('./backend.js');
const { parseTaskNotifications } = await import('./parser.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-status';
const OWNER = '2026-01-02T00:00:00.000Z';
const EARLIER = '2026-01-01T10:00:00.000Z';

function row(sessionId: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function prompt(sessionId: string, timestamp: string): string {
  return row(sessionId, {
    type: 'user',
    uuid: `u-${timestamp}`,
    timestamp,
    message: { role: 'user', content: 'go' },
  });
}

/** The CLI's row for a cut turn, in the text-block shape current transcripts use. */
function interruptMarker(sessionId: string, timestamp: string): string {
  return row(sessionId, {
    type: 'user',
    uuid: `cut-${timestamp}`,
    timestamp,
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
  });
}

function answer(sessionId: string, timestamp: string, text = 'done'): string {
  return row(sessionId, {
    type: 'assistant',
    uuid: `a-${timestamp}`,
    timestamp,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  });
}

function openTool(sessionId: string, timestamp: string): string {
  return row(sessionId, {
    type: 'assistant',
    uuid: `t-${timestamp}`,
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `toolu-${timestamp}`, name: 'Read', input: {} }],
    },
  });
}

function toolCall(
  sessionId: string,
  id: string,
  name: string,
  input: Record<string, unknown>,
  timestamp: string,
): string {
  return row(sessionId, {
    type: 'assistant',
    uuid: `call-${id}`,
    timestamp,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
}

function toolResult(sessionId: string, id: string, text: string, timestamp: string, isError = false): string {
  return row(sessionId, {
    type: 'user',
    uuid: `result-${id}`,
    timestamp,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: isError }],
    },
  });
}

function notification(
  sessionId: string,
  taskIds: string[],
  status: string,
  timestamp: string,
  toolUseId?: string,
): string {
  const ids = taskIds.map((id) => `<task-id>${id}</task-id>`).join('\n');
  const tool = toolUseId ? `\n<tool-use-id>${toolUseId}</tool-use-id>` : '';
  return row(sessionId, {
    type: 'user',
    uuid: `note-${timestamp}`,
    timestamp,
    message: {
      role: 'user',
      content: `<task-notification>\n${ids}${tool}\n<status>${status}</status>\n<summary>saved</summary>\n</task-notification>`,
    },
  });
}

/** A request blob: the CLI replays a message without writing a timestamp. */
function undatedNotification(sessionId: string, taskIds: string[], status: string): string {
  const ids = taskIds.map((id) => `<task-id>${id}</task-id>`).join('\n');
  return `${JSON.stringify({
    sessionId,
    cwd: CWD,
    type: 'user',
    message: {
      role: 'user',
      content: `<task-notification>\n${ids}\n<status>${status}</status>\n</task-notification>`,
    },
  })}\n`;
}

function writeAgent(sessionId: string, agentId: string, lines: string[], meta: Record<string, unknown> = {}): void {
  const dir = path.join(projectDir, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), lines.join(''));
  fs.writeFileSync(
    path.join(dir, `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: agentId, ...meta }),
  );
}

function useSession(name: string, parentLines: string[] = []): string {
  fs.mkdirSync(path.join(projectDir, name, 'subagents'), { recursive: true });
  const file = path.join(projectDir, `${name}.jsonl`);
  fs.writeFileSync(
    file,
    parentLines.length > 0
      ? parentLines.join('')
      : row(name, { type: 'user', uuid: 'stub', timestamp: OWNER, message: { role: 'user', content: 'go' } }),
  );
  __seedSessionIndexForTests([{ backend: 'claude-code', id: name, file }]);
  return name;
}

test('a notification naming several tasks settles all of them', () => {
  const blocks = parseTaskNotifications(
    '<task-notification>\n<task-id>a</task-id>\n<task-id>b</task-id>\n<task-id>c</task-id>\n<status>stopped</status>\n</task-notification>',
  );
  assert.deepEqual(blocks, [{ taskIds: ['a', 'b', 'c'], toolUseId: null, status: 'stopped', summary: null }]);
});

test('a result after the second task id still settles the first', () => {
  const session = useSession('status-multi', [
    notification('', ['a1', 'b1'], 'stopped', EARLIER),
    row('', {
      type: 'user',
      uuid: 'note-result',
      timestamp: '2026-01-01T10:01:00.000Z',
      message: {
        role: 'user',
        content:
          '<task-notification>\n<task-id>c1</task-id>\n<status>completed</status>\n<result><task-notification><task-id>quoted</task-id><status>failed</status></task-notification></result>\n</task-notification>',
      },
    }),
  ]);
  for (const agentId of ['a1', 'b1', 'c1']) {
    writeAgent(session, agentId, [prompt(agentId, EARLIER), openTool(agentId, EARLIER)], {
      finished: false,
    });
  }
  const infos = listSubagents(session, OWNER);
  const byId = new Map(infos.map((info) => [info.agentId, info]));
  assert.equal(byId.get('a1')?.status, 'stopped');
  assert.equal(byId.get('b1')?.status, 'stopped');
  assert.equal(byId.get('c1')?.status, 'completed');
});

test('a foreground call settles from the parent tool result', () => {
  const session = useSession('status-foreground', [
    toolCall('', 'toolu_fg', 'Agent', {}, '2026-01-02T00:00:01.000Z'),
    toolResult('', 'toolu_fg', 'agent answer', '2026-01-02T00:00:30.000Z'),
  ]);
  writeAgent(session, 'fg', [prompt('fg', '2026-01-02T00:00:02.000Z')], {
    toolUseId: 'toolu_fg',
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'completed');
  assert.equal(info?.terminalReason, 'completed');
});

test('an interrupted foreground call is stopped, not completed', () => {
  const session = useSession('status-interrupted', [
    toolCall('', 'toolu_fg', 'Agent', {}, '2026-01-02T00:00:01.000Z'),
    toolResult('', 'toolu_fg', '[Tool call interrupted: stream ended]', '2026-01-02T00:00:30.000Z'),
  ]);
  writeAgent(session, 'fg', [prompt('fg', '2026-01-02T00:00:02.000Z')], {
    toolUseId: 'toolu_fg',
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'interrupted');
});

test('a cut child transcript is stopped even while its run owns it', () => {
  const session = useSession('status-owned-cut');
  writeAgent(session, 'cut', [
    prompt('cut', '2026-01-02T00:00:01.000Z'),
    openTool('cut', '2026-01-02T00:00:05.000Z'),
    interruptMarker('cut', '2026-01-02T00:00:10.000Z'),
  ]);
  // Without the marker this shape is a prompt waiting for work, and the owner
  // made the old code call it running for as long as the paused run lasted.
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'interrupted');
});

test('a cut child transcript from history is stopped, not unknown', () => {
  const session = useSession('status-old-cut');
  writeAgent(session, 'cut', [
    prompt('cut', '2026-01-01T10:00:00.000Z'),
    openTool('cut', '2026-01-01T10:00:05.000Z'),
    interruptMarker('cut', '2026-01-01T10:00:10.000Z'),
  ]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'interrupted');
});

test('an older string-shaped interrupt marker is also an end', () => {
  const session = useSession('status-old-cut-string');
  writeAgent(session, 'cut', [
    prompt('cut', '2026-01-01T10:00:00.000Z'),
    row('cut', {
      type: 'user',
      uuid: 'cut-string',
      timestamp: '2026-01-01T10:00:10.000Z',
      message: { role: 'user', content: '[Request interrupted by user for tool use]' },
    }),
  ]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'interrupted');
});

test('a prompt that only starts with the marker text is not an interrupt', () => {
  const session = useSession('status-cut-lookalike');
  writeAgent(session, 'cut', [
    row('cut', {
      type: 'user',
      uuid: 'lookalike',
      timestamp: '2026-01-01T10:00:10.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user]\nplease continue' }],
      },
    }),
  ]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'unknown');
  assert.equal(info?.terminalReason, 'unknown');
});

test('a resume after the cut reopens the agent', () => {
  const session = useSession('status-cut-resume', [
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'cut' }, '2026-01-02T00:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent cut","resumedAgentId":"cut"}',
      '2026-01-02T00:30:02.000Z',
    ),
  ]);
  writeAgent(session, 'cut', [
    prompt('cut', '2026-01-02T00:00:01.000Z'),
    interruptMarker('cut', '2026-01-02T00:00:10.000Z'),
  ]);
  // The run that issued the resume owns the reopened agent.
  assert.equal(listSubagents(session, '2026-01-02T00:20:00.000Z')[0]?.status, 'running');
  // A run that started after it did not issue it: fate is not ours to say.
  assert.equal(listSubagents(session, '2026-01-02T00:35:00.000Z')[0]?.status, 'unknown');
});

test('a foreground stop with the CLI correction reads as interrupted', () => {
  const session = useSession('status-corrected-stop', [
    toolCall('', 'toolu_fg', 'Agent', {}, '2026-01-02T00:00:01.000Z'),
    toolResult(
      '',
      'toolu_fg',
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran.",
      '2026-01-02T00:00:30.000Z',
      true,
    ),
  ]);
  writeAgent(session, 'fg', [prompt('fg', '2026-01-02T00:00:02.000Z')], {
    toolUseId: 'toolu_fg',
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'interrupted');
});

test('a plain rejection without the correction stays a failure', () => {
  const session = useSession('status-plain-rejection', [
    toolCall('', 'toolu_fg', 'Agent', {}, '2026-01-02T00:00:01.000Z'),
    toolResult(
      '',
      'toolu_fg',
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
      '2026-01-02T00:00:30.000Z',
      true,
    ),
  ]);
  writeAgent(session, 'fg', [prompt('fg', '2026-01-02T00:00:02.000Z')], {
    toolUseId: 'toolu_fg',
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'failed');
  assert.equal(info?.terminalReason, 'failed');
});

test('a launch acknowledgement is not a final answer', () => {
  const session = useSession('status-ack', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T10:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.\nagentId: bg', EARLIER),
  ]);
  writeAgent(session, 'bg', [prompt('bg', '2026-01-01T10:00:00.000Z'), openTool('bg', '2026-01-01T10:00:05.000Z')], {
    toolUseId: 'toolu_bg',
    finished: false,
  });
  const [info] = listSubagents(session, OWNER);
  // No notification and no live owner: history of unknown fate, not "running".
  assert.equal(info?.status, 'unknown');
  assert.equal(info?.terminalReason, 'unknown');
});

test('a background task settles from its task notification', () => {
  const session = useSession('status-task', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T10:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', EARLIER),
    notification('', ['bg'], 'completed', '2026-01-01T10:20:00.000Z'),
  ]);
  writeAgent(session, 'bg', [prompt('bg', '2026-01-01T10:00:01.000Z'), openTool('bg', '2026-01-01T10:00:05.000Z')], {
    toolUseId: 'toolu_bg',
    finished: false,
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'completed');
  assert.equal(info?.terminalReason, 'completed');
});

test('a killed task notification outranks the child transcript interrupt marker', () => {
  // The CLI settles a killed background task as `stopped` in its notification;
  // the child marker is the cut turn's transcript note, not a second task-level
  // terminal. Only a missing parent terminal lets the marker decide.
  const session = useSession('status-killed-marker', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T10:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', '2026-01-01T10:00:01.000Z'),
    notification('', ['bg'], 'killed', '2026-01-01T10:05:00.000Z', 'toolu_bg'),
  ]);
  writeAgent(session, 'bg', [
    prompt('bg', '2026-01-01T10:00:02.000Z'),
    openTool('bg', '2026-01-01T10:00:03.000Z'),
    interruptMarker('bg', '2026-01-01T10:04:59.000Z'),
  ]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'stopped');
  assert.equal(info?.terminalReason, 'stopped');
});

test('an old agent with an open tool is unknown, not interrupted', () => {
  const session = useSession('status-old-open');
  writeAgent(session, 'old', [prompt('old', '2026-01-01T10:00:00.000Z'), openTool('old', '2026-01-01T10:00:05.000Z')]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'unknown');
  assert.equal(info?.terminalReason, 'unknown');
});

test('an old agent that never answered is unknown', () => {
  const session = useSession('status-old-muted');
  writeAgent(session, 'old', [prompt('old', '2026-01-01T10:00:00.000Z')]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'unknown');
  assert.equal(info?.terminalReason, 'unknown');
});

test('an agent started in the current run keeps running with an open tool', () => {
  const session = useSession('status-live');
  writeAgent(session, 'live', [
    prompt('live', '2026-01-02T00:00:01.000Z'),
    openTool('live', '2026-01-02T00:00:05.000Z'),
  ]);
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'running');
  assert.equal(info?.terminalReason, undefined);
});

test("a child task_status is not the agent's own status", () => {
  const session = useSession('status-child');
  writeAgent(session, 'parent-agent', [
    prompt('parent-agent', '2026-01-02T00:00:01.000Z'),
    answer('parent-agent', '2026-01-02T00:00:02.000Z'),
    row('parent-agent', {
      timestamp: '2026-01-02T00:00:03.000Z',
      attachment: { type: 'task_status', taskId: 'child-task', status: 'running' },
    }),
  ]);
  writeAgent(session, 'self-agent', [
    prompt('self-agent', '2026-01-02T00:00:01.000Z'),
    row('self-agent', {
      timestamp: '2026-01-02T00:00:03.000Z',
      attachment: { type: 'task_status', taskId: 'self-agent', status: 'running' },
    }),
  ]);
  const infos = listSubagents(session, OWNER);
  const byId = new Map(infos.map((info) => [info.agentId, info]));
  // The attachment belongs to the child; the agent's own reply ended it.
  assert.equal(byId.get('parent-agent')?.status, 'completed');
  assert.equal(byId.get('self-agent')?.status, 'running');
});

test('a resume acknowledgement reopens a completed agent', () => {
  const session = useSession('status-resume', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T09:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', '2026-01-01T09:00:00.000Z'),
    notification('', ['bg'], 'completed', '2026-01-01T09:10:00.000Z'),
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'bg' }, '2026-01-01T10:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent bg","resumedAgentId":"bg"}',
      '2026-01-01T10:30:02.000Z',
    ),
  ]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T09:00:01.000Z'),
      openTool('bg', '2026-01-01T09:00:05.000Z'),
      answer('bg', '2026-01-01T09:09:00.000Z'),
      prompt('bg', '2026-01-01T10:30:03.000Z'),
      openTool('bg', '2026-01-01T10:30:05.000Z'),
    ],
    { toolUseId: 'toolu_bg', finished: true },
  );
  // The resume belongs to a run that started after the first completion.
  const current = listSubagents(session, '2026-01-01T10:20:00.000Z')[0];
  assert.equal(current?.status, 'running');
  // A newer run did not issue that resume; the agent's fate is not ours to say.
  const later = listSubagents(session, '2026-01-01T10:40:00.000Z')[0];
  assert.equal(later?.status, 'unknown');
});

test('a newer completion without a tool-use id wins over the old one', () => {
  const session = useSession('status-second-completion', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T10:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', EARLIER),
    notification('', ['bg'], 'completed', '2026-01-01T10:20:00.000Z', 'toolu_bg'),
    notification('', ['bg'], 'completed', '2026-01-01T10:25:00.000Z'),
  ]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T10:00:01.000Z'),
      answer('bg', '2026-01-01T10:19:00.000Z'),
      prompt('bg', '2026-01-01T10:22:00.000Z'),
      answer('bg', '2026-01-01T10:24:59.000Z'),
    ],
    { toolUseId: 'toolu_bg', finished: true },
  );
  // The first completion (with the launch tool id) must not shadow the second.
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'completed');
  assert.equal(info?.terminalReason, 'completed');
});

test('a completion after a resume wins over the resume', () => {
  const session = useSession('status-resumed-done', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T09:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', '2026-01-01T09:00:00.000Z'),
    notification('', ['bg'], 'completed', '2026-01-01T09:10:00.000Z', 'toolu_bg'),
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'bg' }, '2026-01-01T10:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent bg","resumedAgentId":"bg"}',
      '2026-01-01T10:30:02.000Z',
    ),
    notification('', ['bg'], 'completed', '2026-01-01T11:00:00.000Z'),
  ]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T09:00:01.000Z'),
      answer('bg', '2026-01-01T09:09:00.000Z'),
      prompt('bg', '2026-01-01T10:30:03.000Z'),
      openTool('bg', '2026-01-01T10:30:05.000Z'),
      answer('bg', '2026-01-01T10:59:59.000Z'),
    ],
    { toolUseId: 'toolu_bg', finished: true },
  );
  // The run that issued the resume still sees the later end, not "running".
  assert.equal(listSubagents(session, '2026-01-01T10:20:00.000Z')[0]?.status, 'completed');
  assert.equal(listSubagents(session, OWNER)[0]?.status, 'completed');
});

test('a resumed agent that answered after the resume is completed without a notification', () => {
  const session = useSession('status-resumed-shape', [
    notification('', ['bg'], 'completed', '2026-01-01T09:10:00.000Z'),
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'bg' }, '2026-01-01T10:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent bg","resumedAgentId":"bg"}',
      '2026-01-01T10:30:02.000Z',
    ),
  ]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T09:00:01.000Z'),
      answer('bg', '2026-01-01T09:09:00.000Z'),
      prompt('bg', '2026-01-01T10:30:03.000Z'),
      answer('bg', '2026-01-01T10:45:00.000Z'),
    ],
    { finished: true },
  );
  assert.equal(listSubagents(session, '2026-01-01T10:20:00.000Z')[0]?.status, 'completed');
});

test('an undated replayed notification cannot settle a task', () => {
  const session = useSession('status-blob', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-01T10:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', EARLIER),
    notification('', ['bg'], 'failed', '2026-01-01T10:20:00.000Z'),
    undatedNotification('', ['bg'], 'completed'),
  ]);
  writeAgent(session, 'bg', [prompt('bg', '2026-01-01T10:00:01.000Z'), openTool('bg', '2026-01-01T10:00:05.000Z')], {
    toolUseId: 'toolu_bg',
    finished: false,
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'failed');
  assert.equal(info?.terminalReason, 'failed');
});

test('a replayed notification cannot make an old completion final again', () => {
  const session = useSession('status-blob-resume', [
    notification('', ['bg'], 'completed', '2026-01-01T09:10:00.000Z'),
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'bg' }, '2026-01-01T10:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent bg","resumedAgentId":"bg"}',
      '2026-01-01T10:30:02.000Z',
    ),
    undatedNotification('', ['bg'], 'completed'),
  ]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T09:00:01.000Z'),
      answer('bg', '2026-01-01T09:09:00.000Z'),
      prompt('bg', '2026-01-01T10:30:03.000Z'),
      openTool('bg', '2026-01-01T10:30:05.000Z'),
    ],
    { finished: true },
  );
  const [info] = listSubagents(session, '2026-01-01T10:20:00.000Z');
  assert.equal(info?.status, 'running');
});

test('child activity after a terminal record reopens it without a resume row', () => {
  const session = useSession('status-reopened', [notification('', ['bg'], 'completed', '2026-01-01T09:10:00.000Z')]);
  writeAgent(
    session,
    'bg',
    [
      prompt('bg', '2026-01-01T09:00:01.000Z'),
      answer('bg', '2026-01-01T09:09:00.000Z'),
      prompt('bg', '2026-01-01T09:30:00.000Z'),
      openTool('bg', '2026-01-01T09:30:05.000Z'),
    ],
    { finished: true },
  );
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'unknown');
  assert.equal(info?.terminalReason, 'unknown');
});

test('a failed SendMessage result does not fail the agent', () => {
  const session = useSession('status-send-failed', [
    toolCall('', 'toolu_send', 'SendMessage', { to: 'fg' }, '2026-01-02T00:00:01.000Z'),
    toolResult('', 'toolu_send', '{"success":false,"error":"no such agent"}', '2026-01-02T00:00:02.000Z', true),
  ]);
  writeAgent(session, 'fg', [prompt('fg', '2026-01-02T00:00:01.000Z'), answer('fg', '2026-01-02T00:00:20.000Z')], {
    toolUseId: 'toolu_send',
  });
  const [info] = listSubagents(session, OWNER);
  assert.equal(info?.status, 'completed');
});

test('the session exposes the resume time used for task liveness', async () => {
  const session = useSession('status-resume-times', [
    toolCall('', 'toolu_resume', 'SendMessage', { to: 'bg' }, '2026-01-01T10:30:00.000Z'),
    toolResult(
      '',
      'toolu_resume',
      '{"success":true,"message":"Resuming agent bg","resumedAgentId":"bg"}',
      '2026-01-01T10:30:02.000Z',
    ),
  ]);
  assert.equal(sessionResumeTimes(session).get('bg'), '2026-01-01T10:30:02.000Z');
  assert.equal((await sessionResumeTimesAsync(session)).get('bg'), '2026-01-01T10:30:02.000Z');
});

test('launch records are bounded by the run that owns them', () => {
  const launch = (agentId: string, timestamp: string) =>
    row(agentId, {
      type: 'user',
      uuid: `launch-${agentId}`,
      timestamp,
      message: {
        role: 'user',
        content: `Running in the background as @${agentId}\n<forked-skill-launch>{"agentId":"${agentId}","skillName":"${agentId}"}</forked-skill-launch>`,
      },
    });
  const session = useSession('status-launch', [
    launch('old1', '2026-01-01T10:00:00.000Z'),
    launch('new1', '2026-01-02T01:00:00.000Z'),
    launch('done1', '2026-01-01T11:00:00.000Z'),
    notification('', ['done1'], 'completed', '2026-01-02T02:00:00.000Z'),
  ]);
  const infos = listSubagents(session, OWNER);
  const byId = new Map(infos.map((info) => [info.agentId, info]));
  assert.equal(byId.get('old1')?.status, 'unknown');
  assert.equal(byId.get('new1')?.status, 'running');
  assert.equal(byId.get('done1')?.status, 'completed');
});

test('a live task reopens an agent whose transcript already settled', () => {
  const session = useSession('status-live', [
    toolCall('', 'toolu_bg', 'Agent', {}, '2026-01-02T00:00:00.000Z'),
    toolResult('', 'toolu_bg', 'Async agent launched successfully.', '2026-01-02T00:00:01.000Z'),
    notification('', ['bg'], 'stopped', '2026-01-02T00:00:10.000Z'),
  ]);
  writeAgent(session, 'bg', [prompt('bg', '2026-01-02T00:00:02.000Z'), answer('bg', '2026-01-02T00:00:03.000Z')], {
    finished: true,
  });
  const [settled] = listSubagents(session, OWNER);
  assert.equal(settled?.status, 'stopped');

  // The run's own task set says the agent is running again; the transcript's
  // terminal record belongs to the previous run.
  const [live] = listSubagents(session, OWNER, new Set(['bg']));
  assert.equal(live?.status, 'running');
  assert.equal(live?.terminalReason, undefined);
});

test('a live task reopens an agent the user had stopped', () => {
  const session = useSession('status-live-stop');
  writeAgent(session, 'bg', [prompt('bg', '2026-01-02T00:00:02.000Z'), answer('bg', '2026-01-02T00:00:03.000Z')], {
    finished: true,
    stoppedByUser: true,
  });
  const [stopped] = listSubagents(session, OWNER);
  assert.equal(stopped?.status, 'stopped');

  const [live] = listSubagents(session, OWNER, new Set(['bg']));
  assert.equal(live?.status, 'running');
});
