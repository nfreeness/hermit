import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Turn derivation is the contract the UI groups and times by, so it is tested
 * against real Claude Code transcript shapes rather than a hand-rolled one:
 * a compaction lands in the middle of a turn (same `promptId` both sides), and
 * the native `system/turn_duration` row is what the duration comes from.
 *
 * `store.ts` reads CLAUDE_CONFIG_DIR at import time, so the env has to be set
 * before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turns-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-turns');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'turn-fixture-0001';
const SESSION_REPEAT = 'turn-fixture-0002';
const SESSION_STEER = 'turn-fixture-0003';
const SESSION_CANCEL = 'turn-fixture-0004';
const SESSION_MANUAL = 'turn-fixture-0005';
const SESSION_STRETCH = 'turn-fixture-0006';
const SESSION_INFLATED = 'turn-fixture-0007';
const SESSION_NOTIFY = 'turn-fixture-0008';

function row(session: string, value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: session,
    cwd: '/private/tmp/hermit-turns',
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

/** A user row that opens (or repeats) a turn. */
function user(
  session: string,
  uuid: string,
  promptId: string,
  text: string,
  timestamp: string,
  parent?: string,
): string {
  return row(session, {
    type: 'user',
    uuid,
    ...(promptId ? { promptId } : {}),
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    message: { role: 'user', content: text },
  });
}

function assistant(session: string, uuid: string, id: string, text: string, timestamp: string, parent: string): string {
  return row(session, {
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      id,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
    },
  });
}

/** Each fixture gets its own session id so tests cannot clobber each other. */
function write(session: string, lines: string[]): string {
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const T1 = 'prompt-1';
const T2 = 'prompt-2';

let file = '';

test('a compaction keeps both halves in one turn', () => {
  file = write(SESSION, [
    user(SESSION, 'u1', T1, 'first question', '2026-01-01T10:00:00.000Z', 'root-1'),
    assistant(SESSION, 'a1', 'msg_1', 'working on it', '2026-01-01T10:00:05.000Z', 'u1'),
    // The boundary has no parent of its own; `logicalParentUuid` is the seam
    // back into the old era, exactly as the CLI writes it.
    row(SESSION, {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'c1',
      parentUuid: null,
      logicalParentUuid: 'a1',
      timestamp: '2026-01-01T10:01:00.000Z',
      compactMetadata: {
        trigger: 'auto',
        preTokens: 169_000,
        postTokens: 17_500,
        preservedSegment: { headUuid: 'u1', anchorUuid: 'a1', tailUuid: 'a1' },
      },
    }),
    assistant(SESSION, 'a2', 'msg_2', 'still working', '2026-01-01T10:02:00.000Z', 'a1'),
    row(SESSION, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'a2',
      timestamp: '2026-01-01T10:31:03.113Z',
      durationMs: 1_863_113,
      messageCount: 470,
    }),
    user(SESSION, 'u2', T2, 'second question', '2026-01-01T10:32:00.000Z', 'd1'),
  ]);

  const parsed = parseSessionFile(file, SESSION, true);
  assert.equal(parsed.turns.length, 2, 'compaction must not split a turn');

  const [first, second] = parsed.turns;
  assert.equal(first.id, 'u1');
  assert.equal(first.durationMs, 1_863_113);
  assert.equal(first.source, 'native');
  assert.equal(first.endedAt, '2026-01-01T10:31:03.113Z');

  // Every item between the two prompts belongs to the first turn, including
  // the compact marker itself.
  const compact = parsed.items.find((item) => item.kind === 'compact');
  assert.ok(compact);
  assert.equal(compact.turnId, 'u1');
  const assistants = parsed.items.filter((item) => item.kind === 'assistant');
  assert.deepEqual(
    assistants.map((item) => item.turnId),
    ['u1', 'u1'],
  );

  // The second turn is still open: no turn_duration row yet.
  assert.equal(second.id, 'u2');
  assert.equal(second.durationMs, undefined);
  assert.equal(second.source, 'span');
});

test('a repeated promptId is one turn, not two', () => {
  const repeated = write(SESSION_REPEAT, [
    user(SESSION_REPEAT, 'u1', T1, 'go', '2026-01-01T10:00:00.000Z', 'root-2'),
    assistant(SESSION_REPEAT, 'a1', 'msg_1', 'ok', '2026-01-01T10:00:05.000Z', 'u1'),
    // claude's own slash-command row appended to the same prompt
    user(SESSION_REPEAT, 'u1b', T1, '/compact', '2026-01-01T10:00:10.000Z', 'a1'),
  ]);

  const parsed = parseSessionFile(repeated, SESSION_REPEAT, true);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].id, 'u1');
  const users = parsed.items.filter((item) => item.kind === 'user');
  assert.deepEqual(
    users.map((item) => item.turnId),
    ['u1', 'u1'],
  );
});

test('closed turns keep their native duration, open ones fall back to a span', () => {
  const parsed = parseSessionFile(file, SESSION, true);
  const closed = parsed.turns[0];
  assert.equal(closed.source, 'native');
  const open = parsed.turns[1];
  assert.equal(open.startedAt, '2026-01-01T10:32:00.000Z');
  assert.equal(open.endedAt, '2026-01-01T10:32:00.000Z');
});

test('a message sent mid-turn joins the running turn under its own uuid', () => {
  const steer = write(SESSION_STEER, [
    user(SESSION_STEER, 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-3'),
    assistant(SESSION_STEER, 'a1', 'msg_1', 'working', '2026-01-01T10:00:05.000Z', 'u1'),
    // The CLI records a steer as an attachment on the running turn; the id it
    // carries is the uuid the client minted for the send, not a new turn.
    row(SESSION_STEER, {
      type: 'attachment',
      uuid: 'att-1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:30.000Z',
      attachment: {
        type: 'queued_command',
        prompt: [{ type: 'text', text: 'also check the tests' }],
        source_uuid: 'steer-uuid-1',
        delivery_id: 'delivery-1',
        commandMode: 'prompt',
        timestamp: '2026-01-01T10:00:30.000Z',
      },
    }),
    assistant(SESSION_STEER, 'a2', 'msg_2', 'checked', '2026-01-01T10:01:00.000Z', 'att-1'),
    row(SESSION_STEER, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'a2',
      timestamp: '2026-01-01T10:01:30.000Z',
      durationMs: 90_000,
      messageCount: 12,
    }),
  ]);

  const parsed = parseSessionFile(steer, SESSION_STEER, true);
  assert.equal(parsed.turns.length, 1, 'a steer must not open a second turn');

  const steerItem = parsed.items.find((item) => item.id === 'steer-uuid-1');
  assert.ok(steerItem, 'the steered text must be in the transcript');
  assert.equal(steerItem.kind, 'user');
  assert.equal(steerItem.text, 'also check the tests');
  assert.equal(steerItem.turnId, 'u1');
  // Ordered where it was written, not appended to the end of the turn.
  const order = parsed.items.map((item) => item.id);
  assert.ok(order.indexOf('steer-uuid-1') > order.indexOf('msg_1'));
  assert.ok(order.indexOf('steer-uuid-1') < order.indexOf('msg_2'));

  // The turn stays one turn for duration purposes too.
  assert.equal(parsed.turns[0].source, 'native');
  assert.equal(parsed.turns[0].durationMs, 90_000);
});

test('a turn that waits on background work sums its activity stretches', () => {
  // Pausing on background work writes a turn_duration for the foreground
  // stretch; the wake-up writes another when the turn finally finishes. The
  // displayed duration is the turn's work, so the stretches add up.
  const stretch = write(SESSION_STRETCH, [
    user(SESSION_STRETCH, 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-6'),
    assistant(SESSION_STRETCH, 'a1', 'msg_1', 'started', '2026-01-01T10:00:05.000Z', 'u1'),
    row(SESSION_STRETCH, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.000Z',
      durationMs: 10_000,
      pendingBackgroundAgentCount: 1,
    }),
    assistant(SESSION_STRETCH, 'a2', 'msg_2', 'woke up', '2026-01-01T10:05:00.000Z', 'd1'),
    row(SESSION_STRETCH, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd2',
      parentUuid: 'a2',
      timestamp: '2026-01-01T10:05:02.000Z',
      durationMs: 2_000,
      pendingBackgroundAgentCount: 0,
    }),
  ]);

  const parsed = parseSessionFile(stretch, SESSION_STRETCH, true);
  assert.equal(parsed.turns.length, 1, 'a wake-up continues the same turn');
  assert.equal(parsed.turns[0].durationMs, 12_000);
  assert.equal(parsed.turns[0].source, 'native');
});

test('a native duration longer than the turn itself is not activity', () => {
  // Real wake-up rows can report a value that spans the wait behind the
  // background task: a transcript was seen giving a 31-second turn 12 minutes.
  // A turn cannot have worked longer than it has existed, so that value is
  // dropped instead of being added to the stretch it closes.
  const inflated = write(SESSION_INFLATED, [
    user(SESSION_INFLATED, 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-7'),
    assistant(SESSION_INFLATED, 'a1', 'msg_1', 'started', '2026-01-01T10:00:05.000Z', 'u1'),
    row(SESSION_INFLATED, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.000Z',
      durationMs: 10_000,
      pendingBackgroundAgentCount: 1,
    }),
    row(SESSION_INFLATED, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd2',
      parentUuid: 'd1',
      timestamp: '2026-01-01T10:00:30.000Z',
      durationMs: 720_000,
      pendingBackgroundAgentCount: 0,
    }),
  ]);

  const parsed = parseSessionFile(inflated, SESSION_INFLATED, true);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].durationMs, 10_000, 'only the foreground stretch is kept');
  assert.equal(parsed.turns[0].source, 'native');
});

test('a wake-up task notification with a new promptId stays in the original turn', () => {
  // The CLI writes the wake-up row with a new promptId, but it is injected
  // context, not a new user prompt: the UI turn keeps its original id so the
  // live clock and the transcript continue the same turn.
  const notification = '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>';
  const notified = write(SESSION_NOTIFY, [
    user(SESSION_NOTIFY, 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-8'),
    assistant(SESSION_NOTIFY, 'a1', 'msg_1', 'started a task', '2026-01-01T10:00:05.000Z', 'u1'),
    row(SESSION_NOTIFY, {
      type: 'user',
      uuid: 'n1',
      promptId: 'wake-prompt',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:05:00.000Z',
      origin: { kind: 'task-notification' },
      promptSource: 'system',
      queueTranscriptOnly: true,
      message: { role: 'user', content: notification },
    }),
    assistant(SESSION_NOTIFY, 'a2', 'msg_2', 'task finished', '2026-01-01T10:05:05.000Z', 'n1'),
  ]);

  const parsed = parseSessionFile(notified, SESSION_NOTIFY, true);
  assert.equal(parsed.turns.length, 1, 'the wake-up must not open a second turn');
  assert.equal(parsed.turns[0]?.id, 'u1');
  assert.ok(!parsed.items.some((item) => item.kind === 'user' && item.text.includes('task-notification')));
  const followUp = parsed.items.find(
    (item) =>
      item.kind === 'assistant' && item.blocks.some((block) => block.kind === 'text' && block.text === 'task finished'),
  );
  assert.ok(followUp, 'the wake-up answer is in the transcript');
  assert.equal(followUp.kind === 'assistant' ? followUp.turnId : null, 'u1');
});

test('a stop marker cancels the turn instead of becoming a prompt', () => {
  const cancelled = write(SESSION_CANCEL, [
    user(SESSION_CANCEL, 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-4'),
    assistant(SESSION_CANCEL, 'a1', 'msg_1', 'working', '2026-01-01T10:00:05.000Z', 'u1'),
    // What Claude Code writes when the user stops the turn: a user-shaped row
    // carrying the marker as text, still under the interrupted turn's prompt.
    row(SESSION_CANCEL, {
      type: 'user',
      uuid: 'u2',
      promptId: T1,
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user]' }],
      },
    }),
    row(SESSION_CANCEL, {
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'u2',
      timestamp: '2026-01-01T10:00:11.000Z',
      durationMs: 11_000,
      messageCount: 2,
    }),
  ]);

  const parsed = parseSessionFile(cancelled, SESSION_CANCEL, true);
  assert.equal(parsed.turns.length, 1, 'the marker must not open a new turn');
  assert.equal(parsed.turns[0].aborted, true);
  assert.ok(
    !parsed.items.some((item) => item.kind === 'user' && item.text.includes('Request interrupted')),
    'the marker must not render as a user bubble',
  );
});

test('a shutdown interrupt is not reported as a user cancellation', () => {
  const shutdown = write(SESSION_CANCEL + '-shutdown', [
    user(SESSION_CANCEL + '-shutdown', 'u1', T1, 'start', '2026-01-01T10:00:00.000Z', 'root-5'),
    assistant(SESSION_CANCEL + '-shutdown', 'a1', 'msg_1', 'working', '2026-01-01T10:00:05.000Z', 'u1'),
    // A server restart writes the same marker, but the session banner already
    // explains it; it must not read as "用户已取消".
    row(SESSION_CANCEL + '-shutdown', {
      type: 'user',
      uuid: 'u2',
      promptId: T1,
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.000Z',
      interruptedByShutdown: true,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
      },
    }),
  ]);

  const parsed = parseSessionFile(shutdown, SESSION_CANCEL + '-shutdown', true);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].aborted, undefined);
  assert.equal(parsed.turns[0].shutdown, true, 'the turn reports the writer shutting down');
  assert.ok(
    !parsed.items.some((item) => item.kind === 'user' && item.text.includes('Request interrupted')),
    'the shutdown marker must not render either',
  );
});

test('a manual compaction follows the /compact row it belongs to', () => {
  // The CLI appends the boundary and the summary before the `/compact` row the
  // reader sent, so file order and time order disagree: filing the marker when
  // the boundary row was read put it at the end of the turn above the bubble.
  const manual = write(SESSION_MANUAL, [
    user(SESSION_MANUAL, 'u1', T1, 'first question', '2026-01-01T10:00:00.000Z', 'root-m1'),
    assistant(SESSION_MANUAL, 'a1', 'msg_1', 'done', '2026-01-01T10:00:12.000Z', 'u1'),
    row(SESSION_MANUAL, {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'c1',
      parentUuid: null,
      logicalParentUuid: 'a1',
      timestamp: '2026-01-01T10:01:30.000Z',
      compactMetadata: {
        trigger: 'manual',
        preTokens: 225_300,
        postTokens: 14_200,
        durationMs: 76_500,
        preservedSegment: { headUuid: 'u1', anchorUuid: 's1', tailUuid: 'a1' },
        preservedMessages: { uuids: ['u1', 'a1'] },
      },
    }),
    row(SESSION_MANUAL, {
      type: 'user',
      uuid: 's1',
      parentUuid: 'c1',
      promptId: T2,
      timestamp: '2026-01-01T10:01:30.000Z',
      isCompactSummary: true,
      message: { role: 'user', content: 'summary of the first turn' },
    }),
    // The command row carries the time the reader typed it, so the transcript
    // cannot just sort by timestamp either.
    user(SESSION_MANUAL, 'cc1', T2, '<command-name>/compact</command-name>', '2026-01-01T10:00:30.000Z', 's1'),
    user(
      SESSION_MANUAL,
      'cc2',
      T2,
      '<local-command-stdout>Compacted</local-command-stdout>',
      '2026-01-01T10:01:31.000Z',
      'cc1',
    ),
  ]);

  const parsed = parseSessionFile(manual, SESSION_MANUAL, true);
  const command = parsed.items.findIndex((item) => item.kind === 'user' && item.text === '/compact');
  const marker = parsed.items.findIndex((item) => item.kind === 'compact');
  assert.ok(command >= 0, 'the command is a bubble the reader can see');
  assert.equal(marker, command + 1, 'the marker comes after the command, not before it');

  const compact = parsed.items[marker];
  assert.ok(compact?.kind === 'compact');
  assert.equal(compact.turnId, parsed.items[command]?.turnId, 'the marker belongs to the command turn');
  assert.equal(compact.summary, 'summary of the first turn', 'the summary stays folded into the marker');
  assert.equal(compact.trigger, 'manual');

  // Compaction is not the finished turn's work: its span ends at its last row.
  assert.equal(parsed.turns[0]?.id, 'u1');
  assert.equal(parsed.turns[0]?.endedAt, '2026-01-01T10:00:12.000Z');
});

test('a compaction whose command row never arrives falls back to the turn it followed', () => {
  // A rewind can drop the `/compact` bubble, and a writer can die between the
  // boundary and the command. The next ordinary prompt then has to file the
  // waiting marker: against the turn above, without borrowing the new turn's
  // id and without stretching the old turn's span to the compaction.
  const session = SESSION_MANUAL + '-orphan';
  const file = write(session, [
    user(session, 'u1', T1, 'first question', '2026-01-01T10:00:00.000Z', 'root-m3'),
    assistant(session, 'a1', 'msg_1', 'done', '2026-01-01T10:00:12.000Z', 'u1'),
    row(session, {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'c1',
      parentUuid: null,
      logicalParentUuid: 'a1',
      timestamp: '2026-01-01T10:01:30.000Z',
      compactMetadata: {
        trigger: 'manual',
        preTokens: 225_300,
        postTokens: 14_200,
        preservedSegment: { headUuid: 'u1', anchorUuid: 'a1', tailUuid: 'a1' },
      },
    }),
    row(session, {
      type: 'user',
      uuid: 's1',
      parentUuid: 'c1',
      promptId: T2,
      timestamp: '2026-01-01T10:01:30.000Z',
      isCompactSummary: true,
      message: { role: 'user', content: 'summary of the first turn' },
    }),
    user(session, 'u2', T2, 'next question', '2026-01-01T10:02:00.000Z', 's1'),
  ]);

  const parsed = parseSessionFile(file, session, true);
  const next = parsed.items.findIndex((item) => item.kind === 'user' && item.text === 'next question');
  const marker = parsed.items.findIndex((item) => item.kind === 'compact');
  assert.ok(next >= 0, 'the next prompt still opens its own turn');
  assert.ok(marker >= 0, 'the waiting marker is not dropped');
  assert.ok(marker < next, 'the marker stays with the turn it ended, before the next prompt');
  assert.equal(parsed.items[marker]?.turnId, 'u1', 'the marker belongs to the turn it followed');
  assert.equal(parsed.turns[0]?.endedAt, '2026-01-01T10:00:12.000Z', 'compaction does not stretch the old turn');
  assert.notEqual(parsed.items[next]?.turnId, 'u1', 'the next prompt opens a new turn');
});

test('a compaction read before its command row waits for it', () => {
  // The boundary and the command row are separate appends. A read that lands
  // between them must not file the marker against the turn above; the append
  // that carries the command finishes the job.
  const session = SESSION_MANUAL + '-late';
  const file = write(session, [
    user(session, 'u1', T1, 'first question', '2026-01-01T10:00:00.000Z', 'root-m2'),
    assistant(session, 'a1', 'msg_1', 'done', '2026-01-01T10:00:12.000Z', 'u1'),
    row(session, {
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'c1',
      parentUuid: null,
      logicalParentUuid: 'a1',
      timestamp: '2026-01-01T10:01:30.000Z',
      compactMetadata: {
        trigger: 'manual',
        preTokens: 225_300,
        postTokens: 14_200,
        // The seam anchors on the old tail here so the first read already
        // resolves the era above it; this test is about the append that
        // carries the command, not about stitching.
        preservedSegment: { headUuid: 'u1', anchorUuid: 'a1', tailUuid: 'a1' },
      },
    }),
  ]);

  const early = parseSessionFile(file, session, true);
  assert.ok(!early.items.some((item) => item.kind === 'compact'), 'the marker waits for the row that fixes its place');

  fs.appendFileSync(
    file,
    [
      row(session, {
        type: 'user',
        uuid: 's1',
        parentUuid: 'c1',
        promptId: T2,
        timestamp: '2026-01-01T10:01:30.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'summary of the first turn' },
      }),
      user(session, 'cc1', T2, '<command-name>/compact</command-name>', '2026-01-01T10:00:30.000Z', 's1'),
    ].join('\n') + '\n',
  );

  const late = parseSessionFile(file, session, true);
  const command = late.items.findIndex((item) => item.kind === 'user' && item.text === '/compact');
  const marker = late.items.findIndex((item) => item.kind === 'compact');
  assert.ok(command >= 0);
  assert.equal(marker, command + 1);
  assert.equal(late.items[marker]?.turnId, late.items[command]?.turnId);
  assert.equal(late.turns[0]?.endedAt, '2026-01-01T10:00:12.000Z');
});
