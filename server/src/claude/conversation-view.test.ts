import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fc from 'fast-check';

/**
 * End-to-end coverage for the view resolver: the CLI's checkpoint dead ends
 * (D1), branch metadata, and the incremental path staying equivalent to a
 * full read after an append.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-view-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-view');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-view';

function row(session: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId: session,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function user(
  session: string,
  uuid: string,
  text: string,
  timestamp: string,
  parent: string | null,
  promptId = `prompt-${uuid}`,
): string {
  return row(session, {
    type: 'user',
    uuid,
    promptId,
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    message: { role: 'user', content: text },
  });
}

function assistant(
  session: string,
  uuid: string,
  messageId: string,
  text: string,
  timestamp: string,
  parent: string,
): string {
  return row(session, {
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      id: messageId,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
    },
  });
}

function system(
  session: string,
  uuid: string,
  subtype: string,
  timestamp: string,
  parent: string | null,
  extra: Record<string, unknown> = {},
): string {
  return row(session, {
    type: 'system',
    subtype,
    uuid,
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    ...extra,
  });
}

function lastPrompt(session: string, leafUuid: string | null, explicit = false): string {
  return row(session, {
    type: 'last-prompt',
    lastPrompt: 'x',
    leafUuid,
    ...(explicit ? { explicit: true } : {}),
  });
}

function write(session: string, lines: string[]): string {
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(file, lines.join(''));
  return file;
}

test('D1: a dead-end checkpoint still shows the final user message and reply', () => {
  const session = 'd1-dead-end';
  const file = write(session, [
    user(session, 'u1', 'question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'answer', '2026-01-01T10:00:05.000Z', 'u1'),
    system(session, 'td', 'turn_duration', '2026-01-01T10:00:06.000Z', 'a1'),
    system(session, 'aw', 'away_summary', '2026-01-01T10:00:07.000Z', 'td', {
      content: 'summary',
    }),
    lastPrompt(session, 'aw'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['question'],
  );
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'assistant').map((item) => item.turnId),
    ['u1'],
  );
  assert.equal(parsed.branches.length, 0);
});

test('a sibling branch is reported but not rendered in the selected chain', () => {
  const session = 'branch';
  const file = write(session, [
    user(session, 'u1', 'start', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
    // Selected continuation.
    user(session, 'u2', 'selected', '2026-01-01T10:00:10.000Z', 'a1'),
    assistant(session, 'a2', 'm2', 'selected answer', '2026-01-01T10:00:15.000Z', 'u2'),
    // Abandoned branch.
    user(session, 'b1', 'abandoned', '2026-01-01T10:00:20.000Z', 'a1'),
    assistant(session, 'b2', 'm3', 'abandoned answer', '2026-01-01T10:00:25.000Z', 'b1'),
    lastPrompt(session, 'a2'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.equal(parsed.summary.branchCount, 1);
  assert.equal(parsed.branches.length, 1);
  assert.equal(parsed.branches[0]!.tipUuid, 'b2');
  assert.equal(parsed.branches[0]!.divergenceUuid, 'a1');
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['start', 'selected'],
  );
});

test('an appended turn is incremental and identical to a full read', () => {
  const session = 'incremental';
  const base = [
    user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
    lastPrompt(session, 'a1'),
  ];
  const file = write(session, base);
  const first = parseSessionFile(file, session, true);
  assert.equal(first.items.filter((item) => item.kind === 'user').length, 1);
  assert.equal(first.items.filter((item) => item.kind === 'assistant').length, 1);

  fs.appendFileSync(
    file,
    [
      user(session, 'u2', 'two', '2026-01-01T10:01:00.000Z', 'a1'),
      assistant(session, 'a2', 'm2', 'second', '2026-01-01T10:01:05.000Z', 'u2'),
      lastPrompt(session, 'a2'),
    ].join(''),
  );
  const second = parseSessionFile(file, session, true);
  assert.deepEqual(
    second.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['one', 'two'],
  );
  assert.equal(second.turns.length, 2);
});

test('a rewind appended to the file falls back to a full read', () => {
  const session = 'rewind';
  const base = [
    user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
    user(session, 'u2', 'two', '2026-01-01T10:01:00.000Z', 'a1'),
    assistant(session, 'a2', 'm2', 'second', '2026-01-01T10:01:05.000Z', 'u2'),
    lastPrompt(session, 'a2'),
  ];
  const file = write(session, base);
  parseSessionFile(file, session, true);

  fs.appendFileSync(
    file,
    [
      user(session, 'r1', 'rewound', '2026-01-01T10:02:00.000Z', 'a1'),
      assistant(session, 'r2', 'm3', 'rewound answer', '2026-01-01T10:02:05.000Z', 'r1'),
      lastPrompt(session, 'r2'),
    ].join(''),
  );
  const parsed = parseSessionFile(file, session, true);
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['one', 'rewound'],
  );
});

test('rewind to empty shows no conversation rows', () => {
  const session = 'cleared';
  const file = write(session, [
    user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
    lastPrompt(session, null, true),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.equal(parsed.items.filter((item) => item.kind === 'user' || item.kind === 'assistant').length, 0);
  assert.equal(parsed.turns.length, 0);
});

test('a boundary with no resolvable leaf drops the old era', () => {
  const session = 'boundary-empty';
  const file = write(session, [
    user(session, 'u1', 'old question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'old answer', '2026-01-01T10:00:05.000Z', 'u1'),
    system(session, 'b1', 'compact_boundary', '2026-01-01T10:00:06.000Z', null),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.equal(parsed.items.filter((item) => item.kind === 'user' || item.kind === 'assistant').length, 0);
  assert.equal(parsed.turns.length, 0);
});

test('a metadata-only first read does not leak into the appended view', () => {
  const session = 'meta-first';
  const file = write(session, [
    row(session, {
      type: 'attachment',
      uuid: 'att',
      timestamp: '2026-01-01T09:59:00.000Z',
      attachment: { type: 'model', identity: { modelId: 'claude-test' } },
    }),
  ]);
  const first = parseSessionFile(file, session, true);
  assert.equal(first.items.filter((item) => item.kind === 'user' || item.kind === 'assistant').length, 0);
  // The fixture must actually produce a bookkeeping row; otherwise this test
  // would pass even if the incremental path replayed the old attachment.
  assert.equal(
    first.items.some((item) => item.kind === 'internal' && item.type === 'attachment:model'),
    true,
  );

  fs.appendFileSync(
    file,
    [
      user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
      assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
      lastPrompt(session, 'a1'),
    ].join(''),
  );
  const incremental = parseSessionFile(file, session, true);

  // The incremental path must equal a full read: the attachment was inactive
  // before the turn existed and must not survive in `items`.
  const fullFile = path.join(projectDir, `${session}-full.jsonl`);
  fs.copyFileSync(file, fullFile);
  const full = parseSessionFile(fullFile, `${session}-full`, true);
  assert.deepEqual(incremental.items, full.items);
  assert.equal(
    incremental.items.some((item) => item.kind === 'user'),
    true,
  );
});

test('a child written before its parent falls back to a full read', () => {
  const session = 'early-meta';
  const file = write(session, [
    user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first', '2026-01-01T10:00:05.000Z', 'u1'),
    // The parent (`u2`) is written later; the row is inactive for now.
    row(session, {
      type: 'attachment',
      uuid: 'att',
      parentUuid: 'u2',
      timestamp: '2026-01-01T10:00:06.000Z',
      attachment: { type: 'model', identity: { modelId: 'claude-test' } },
    }),
    lastPrompt(session, 'a1', true),
  ]);
  const first = parseSessionFile(file, session, true);
  assert.equal(
    first.items.some((item) => item.kind === 'internal' && item.type === 'attachment:model'),
    false,
  );

  fs.appendFileSync(
    file,
    [
      user(session, 'u2', 'two', '2026-01-01T10:01:00.000Z', 'a1'),
      assistant(session, 'a2', 'm2', 'second', '2026-01-01T10:01:05.000Z', 'u2'),
      lastPrompt(session, 'a2'),
    ].join(''),
  );
  const incremental = parseSessionFile(file, session, true);

  const fullFile = path.join(projectDir, `${session}-full.jsonl`);
  fs.copyFileSync(file, fullFile);
  const full = parseSessionFile(fullFile, `${session}-full`, true);
  assert.deepEqual(incremental.items, full.items);
  // The attachment hangs off the newly appended parent, so it becomes active.
  assert.equal(
    incremental.items.some((item) => item.kind === 'internal' && item.type === 'attachment:model'),
    true,
  );
});

test('a compacted session still shows every era, not only the newest one', () => {
  const session = 'history-eras';
  const file = write(session, [
    user(session, 'u1', 'first question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first answer', '2026-01-01T10:00:05.000Z', 'u1'),
    system(session, 'b1', 'compact_boundary', '2026-01-01T10:00:06.000Z', null, {
      compactMetadata: {
        trigger: 'auto',
        preservedSegment: { headUuid: 'u1', anchorUuid: 'cs', tailUuid: 'a1' },
        preservedMessages: { uuids: ['u1', 'a1'], anchorUuid: 'cs' },
      },
    }),
    row(session, {
      type: 'user',
      uuid: 'cs',
      parentUuid: 'b1',
      isCompactSummary: true,
      timestamp: '2026-01-01T10:00:07.000Z',
      message: { role: 'user', content: 'summary of the earlier conversation' },
    }),
    user(session, 'u2', 'second question', '2026-01-01T10:00:08.000Z', 'cs'),
    assistant(session, 'a2', 'm2', 'second answer', '2026-01-01T10:00:09.000Z', 'u2'),
    lastPrompt(session, 'a2'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['first question', 'second question'],
  );
  assert.equal(parsed.items[0]?.kind, 'user', 'the transcript opens on the first prompt');
  assert.equal(
    parsed.items.some((item) => item.kind === 'compact'),
    true,
  );
});

test('bookkeeping rows written before a compaction are still emitted', () => {
  const session = 'history-bookkeeping';
  const file = write(session, [
    user(session, 'u1', 'first question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'first answer', '2026-01-01T10:00:05.000Z', 'u1'),
    // A row with no uuid: `n_o` never deletes it, so it stays in file order.
    row(session, { type: 'mode', mode: 'plan', timestamp: '2026-01-01T10:00:05.500Z' }),
    system(session, 'b1', 'compact_boundary', '2026-01-01T10:00:06.000Z', null, {
      compactMetadata: {
        trigger: 'auto',
        preservedSegment: { headUuid: 'u1', anchorUuid: 'cs', tailUuid: 'a1' },
        preservedMessages: { uuids: ['u1', 'a1'], anchorUuid: 'cs' },
      },
    }),
    row(session, {
      type: 'user',
      uuid: 'cs',
      parentUuid: 'b1',
      isCompactSummary: true,
      timestamp: '2026-01-01T10:00:07.000Z',
      message: { role: 'user', content: 'summary' },
    }),
    user(session, 'u2', 'second question', '2026-01-01T10:00:08.000Z', 'cs'),
    assistant(session, 'a2', 'm2', 'second answer', '2026-01-01T10:00:09.000Z', 'u2'),
    lastPrompt(session, 'a2'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.equal(
    parsed.items.some((item) => item.kind === 'internal' && item.type === 'mode'),
    true,
  );
});

test('informational feedback becomes a notice in the parsed transcript', () => {
  const session = 'informational';
  const file = write(session, [
    user(session, 'u1', 'question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'answer', '2026-01-01T10:00:05.000Z', 'u1'),
    system(session, 'inf1', 'informational', '2026-01-01T10:00:06.000Z', 'a1', {
      content: 'Stop says: hook warning',
      level: 'notice',
    }),
    system(session, 'inf2', 'informational', '2026-01-01T10:00:07.000Z', 'inf1', {
      content: 'status only',
      level: 'info',
    }),
    system(session, 'inf3', 'informational', '2026-01-01T10:00:08.000Z', 'inf2', {
      content: 'blocked',
      level: 'warning',
    }),
    lastPrompt(session, 'inf3'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  const notices = parsed.items.filter((item) => item.kind === 'notice');
  assert.deepEqual(
    notices.map((item) => ({ id: item.id, text: item.text, level: item.level })),
    [
      { id: 'inf1', text: 'Stop says: hook warning', level: 'info' },
      { id: 'inf3', text: 'blocked', level: 'warning' },
    ],
  );
  assert.equal(
    notices.some((item) => item.text === 'status only'),
    false,
    'info-level informational lines are not rendered as notices',
  );
});

test('a replayed row is emitted once, not once per copy', () => {
  const session = 'replayed-row';
  const file = write(session, [
    user(session, 'u1', 'one', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'answer', '2026-01-01T10:00:05.000Z', 'u1'),
    lastPrompt(session, 'a1'),
    // The CLI re-appends the same block; the uuid is the identity.
    user(session, 'u1', 'one', '2026-01-01T10:00:10.000Z', null),
    assistant(session, 'a1', 'm1', 'answer', '2026-01-01T10:00:11.000Z', 'u1'),
    lastPrompt(session, 'a1'),
  ]);
  const parsed = parseSessionFile(file, session, true);
  assert.equal(parsed.items.filter((item) => item.kind === 'user').length, 1);
  assert.equal(parsed.items.filter((item) => item.kind === 'assistant').length, 1);
});

test('the summary names the active branch’s last turn across an edit', () => {
  const session = 'edit-branch-last-turn';
  const file = write(session, [
    user(session, 'u1', 'first', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'one', '2026-01-01T10:00:05.000Z', 'u1'),
    user(session, 'u2', 'second', '2026-01-01T10:01:00.000Z', 'a1'),
    assistant(session, 'a2', 'm2', 'two', '2026-01-01T10:01:05.000Z', 'u2'),
    lastPrompt(session, 'a2'),
  ]);
  assert.equal(parseSessionFile(file, session, true).summary.lastTurnId, 'u2');

  // The edited prompt is a sibling of u2: a new branch off the same parent.
  fs.appendFileSync(
    file,
    [
      user(session, 'u3', 'second, edited', '2026-01-01T10:02:00.000Z', 'a1'),
      assistant(session, 'a3', 'm3', 'three', '2026-01-01T10:02:05.000Z', 'u3'),
      lastPrompt(session, 'a3'),
    ].join(''),
  );
  const parsed = parseSessionFile(file, session, true);
  assert.equal(parsed.summary.lastTurnId, 'u3');
  assert.deepEqual(
    parsed.items.filter((item) => item.kind === 'user').map((item) => item.text),
    ['first', 'second, edited'],
  );
});

let propertyCases = 0;

test('any append keeps the incremental read identical to a full read', () => {
  // The cached path consumes only the appended bytes and re-resolves the view;
  // a full read parses the same bytes from scratch. Anything the converter
  // carries across the seam — turn ids, branches, live flags, history — must
  // come out the same. Rewinds make the append a sibling branch instead of a
  // continuation, so the fallback and the fast path are both exercised.
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          text: fc.string({ minLength: 1, maxLength: 24 }),
          rewind: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 },
      ),
      fc.nat({ max: 10_000 }),
      (turns, splitSeed) => {
        const session = `property-${propertyCases++}`;
        const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
        const rows: string[] = [];
        const assistants: string[] = [];
        let parent: string | null = null;

        turns.forEach((turn, index) => {
          const userUuid = `u${index}`;
          const assistantUuid = `a${index}`;
          // A rewind parents the prompt to an earlier reply; otherwise the
          // prompt continues from the previous turn.
          const chosen =
            turn.rewind && assistants.length > 1 ? assistants[(index * 5) % (assistants.length - 1)]! : parent;
          rows.push(user(session, userUuid, turn.text, at(index * 2), chosen));
          rows.push(assistant(session, assistantUuid, `m${index}`, `answer ${index}`, at(index * 2 + 1), userUuid));
          assistants.push(assistantUuid);
          parent = assistantUuid;
        });
        rows.push(lastPrompt(session, parent));

        const split = splitSeed % rows.length;
        const file = write(session, rows.slice(0, split));
        // Prime the cache on the prefix, then append the rest.
        parseSessionFile(file, session, true);
        fs.appendFileSync(file, rows.slice(split).join(''));

        // A different path and id force a full parse of the same bytes.
        const fullSession = `${session}-full`;
        const fullFile = write(fullSession, rows);
        const incremental = parseSessionFile(file, session, true);
        const full = parseSessionFile(fullFile, fullSession, true);

        assert.deepEqual(incremental.items, full.items);
        assert.deepEqual(incremental.turns, full.turns);
        assert.deepEqual(incremental.branches, full.branches);
        assert.equal(incremental.historyTruncated, full.historyTruncated);
      },
    ),
    { numRuns: 20 },
  );
});

function attachmentRow(
  session: string,
  uuid: string,
  timestamp: string,
  parent: string | null,
  attachment: Record<string, unknown>,
): string {
  return row(session, {
    type: 'attachment',
    uuid,
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    attachment,
  });
}

test('a hook system message becomes a notice where the hook fired', () => {
  const session = 'hook-message';
  const file = write(session, [
    user(session, 'u1', 'question', '2026-01-01T10:00:00.000Z', null),
    assistant(session, 'a1', 'm1', 'answer', '2026-01-01T10:00:05.000Z', 'u1'),
    attachmentRow(session, 'hook-1', '2026-01-01T10:00:06.000Z', 'a1', {
      type: 'hook_system_message',
      content: '[verify] 改到测试文件了',
      hookName: 'Stop',
      hookEvent: 'Stop',
    }),
    user(session, 'u2', 'next question', '2026-01-01T10:00:07.000Z', 'hook-1'),
    lastPrompt(session, 'u2'),
  ]);

  const parsed = parseSessionFile(file, session, true);
  const hook = parsed.items.find((item) => item.kind === 'notice' && item.id === 'hook-1');
  assert.ok(hook && hook.kind === 'notice');
  assert.equal(hook.text, 'Stop says: [verify] 改到测试文件了');
  assert.equal(hook.level, 'info');

  const hookIndex = parsed.items.findIndex((item) => item.kind === 'notice' && item.id === 'hook-1');
  const replyIndex = parsed.items.findIndex((item) => item.kind === 'assistant');
  const nextIndex = parsed.items.findIndex((item) => item.kind === 'user' && item.text === 'next question');
  assert.ok(replyIndex < hookIndex, 'the notice follows the reply it belongs to');
  assert.ok(hookIndex < nextIndex, 'the notice stays above the next prompt');
});

test('a multi-line hook message prefixes every line', () => {
  const session = 'hook-multiline';
  const file = write(session, [
    user(session, 'u1', 'question', '2026-01-01T10:00:00.000Z', null),
    attachmentRow(session, 'hook-1', '2026-01-01T10:00:01.000Z', 'u1', {
      type: 'hook_system_message',
      content: 'first\nsecond',
      hookName: 'PreToolUse',
    }),
    lastPrompt(session, 'hook-1'),
  ]);

  const parsed = parseSessionFile(file, session, true);
  const hook = parsed.items.find((item) => item.kind === 'notice' && item.id === 'hook-1');
  assert.ok(hook && hook.kind === 'notice');
  assert.equal(hook.text, 'PreToolUse says: first\nPreToolUse says: second');
});
