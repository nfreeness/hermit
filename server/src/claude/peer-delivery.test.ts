import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import {
  classifyPeerDeliveryText,
  peerDeliveryMsgIds,
  peerDeliveryNoticeText,
  readPeerDeliveryPrompt,
  readPeerDeliveryRow,
} from './peer-delivery.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-peer-delivery-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-peer-delivery');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseInformational } = await import('../agent/events.js');
const { parseSessionFile } = await import('./parser.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const HELD_NOTICE = [
  '[Cross-session delivery notice] Your message to another session was held by that session',
  '(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: cc56334f-7595-4665-b3c4-a4953760e576).',
  'NOT delivered: its Claude has not seen it. Do not report it as delivered, do not wait for a reply,',
  'and do not resend while held. Another notice follows on release, denial or expiry.',
].join(' ');

const EXPIRED_NOTICE = [
  '[Cross-session delivery notice] Your message to another session was not approved before expiry',
  "(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-exp). Not delivered to that session's Claude, and nothing",
  'is waiting there. Do not wait for a reply, and do not resend unprompted.',
].join(' ');

const DELIVERED_NOTICE = [
  '[Cross-session delivery notice] Your message to another session was approved and released to that session',
  '(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-ok).',
].join(' ');

const EXPIRED_WARNING =
  "Cross-session message expired without approval (recipient: @peer-project-d3). It was never approved, so it wasn't delivered and nothing is waiting in that session. Claude was told.";

const DENIED_NOTICE = [
  '[Cross-session delivery notice] Your message to another session was denied by the recipient user',
  "(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-denied). Not delivered to that session's Claude.",
].join(' ');

const DENIED_WARNING =
  "Cross-session message denied (recipient: @peer-project-d3). The recipient's user declined it; it was not delivered.";

const DROPPED_NOTICE = [
  "[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session's inbox",
  '(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-drop) and NOT delivered. Treat them as unsent.',
].join(' ');

const DROPPED_NOTICE_SECOND = DROPPED_NOTICE.replace('2879.sock', '2880.sock').replace('m-drop', 'm-drop-2');

const DROPPED_WARNING =
  "Cross-session message was dropped at the recipient session's inbox (recipient: @peer-project-d3) and not delivered. Claude was told not to resend right away.";

const REFUSED_NOTICE =
  '[Cross-session delivery notice] Your message to another session was refused (recipient: uds:/tmp/cc-socks/1.sock; msg_id: m-refused): that session is not accepting cross-session messages.';

const HELD_WARNING =
  "Cross-session message held by the receiving session (recipient: @peer-project-d3). Claude in that session hasn't seen it. The usual cause is that the two sessions are in different permission modes.";

test('delivery notices classify lifecycle outcomes and keep only terminal failures', () => {
  assert.deepEqual(classifyPeerDeliveryText(HELD_NOTICE), { action: 'hide' });
  assert.deepEqual(classifyPeerDeliveryText(DELIVERED_NOTICE), { action: 'hide' });
  assert.deepEqual(classifyPeerDeliveryText(HELD_WARNING), { action: 'hide' });
  assert.deepEqual(
    classifyPeerDeliveryText(
      'Cross-session message released after approval (recipient: @peer-project-d3). It was approved and released to that session (final delivery is up to their queue).',
    ),
    { action: 'hide' },
  );

  assert.deepEqual(classifyPeerDeliveryText(EXPIRED_NOTICE), {
    action: 'notice',
    code: 'peer_delivery_expired',
    text: '跨会话消息未送达：未获批准，已过期',
  });
  assert.deepEqual(classifyPeerDeliveryText(EXPIRED_WARNING), {
    action: 'notice',
    code: 'peer_delivery_expired',
    detail: '@peer-project-d3',
    text: '发给 @peer-project-d3 的跨会话消息未送达：未获批准，已过期',
  });
  assert.deepEqual(
    classifyPeerDeliveryText(
      "[Cross-session delivery notice] Your message to another session was denied by the recipient user (recipient: @peer-project-d3; msg_id: m-d). Not delivered to that session's Claude.",
    ),
    {
      action: 'notice',
      code: 'peer_delivery_denied',
      detail: '@peer-project-d3',
      text: '发给 @peer-project-d3 的跨会话消息未送达：对方用户已拒绝',
    },
  );
  assert.deepEqual(
    classifyPeerDeliveryText(
      "Cross-session message denied (recipient: @peer-project-d3). The recipient's user declined it; it was not delivered.",
    ),
    {
      action: 'notice',
      code: 'peer_delivery_denied',
      detail: '@peer-project-d3',
      text: '发给 @peer-project-d3 的跨会话消息未送达：对方用户已拒绝',
    },
  );
  assert.deepEqual(
    classifyPeerDeliveryText(
      '[Cross-session delivery notice] Your message to another session was refused (recipient: uds:/tmp/cc-socks/1.sock; msg_id: m-r): that session is not accepting cross-session messages.',
    ),
    {
      action: 'notice',
      code: 'peer_delivery_refused',
      text: '跨会话消息未送达：对方会话不接收跨会话消息',
    },
  );
  assert.deepEqual(
    classifyPeerDeliveryText(
      "[Cross-session delivery notice] Do not resend now: one of your messages to another session was dropped at that session's inbox (recipient: @peer-project-d3; msg_id: m-x) and NOT delivered. Treat them as unsent.",
    ),
    {
      action: 'notice',
      code: 'peer_delivery_dropped',
      detail: '@peer-project-d3',
      text: '发给 @peer-project-d3 的跨会话消息未送达：对方会话已丢弃',
    },
  );
  assert.deepEqual(peerDeliveryMsgIds(EXPIRED_NOTICE), ['m-exp']);
  assert.deepEqual(peerDeliveryMsgIds(EXPIRED_WARNING), []);
  assert.deepEqual(
    peerDeliveryMsgIds(
      '[Cross-session delivery notice] Your messages were not approved before expiry (recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-agg-1, m-agg-2).',
    ),
    ['m-agg-1', 'm-agg-2'],
  );
  assert.deepEqual(
    classifyPeerDeliveryText(
      "Cross-session message was dropped at the recipient session's inbox (recipient: @peer-project-d3) and not delivered. Claude was told not to resend right away.",
    ),
    {
      action: 'notice',
      code: 'peer_delivery_dropped',
      detail: '@peer-project-d3',
      text: '发给 @peer-project-d3 的跨会话消息未送达：对方会话已丢弃',
    },
  );
  assert.deepEqual(
    classifyPeerDeliveryText(
      'Cross-session message not delivered (recipient: @peer-project-d3): that session reports that messages came faster than it accepts. NOT delivered; do not wait for a reply.',
    ),
    {
      action: 'notice',
      code: 'peer_delivery_failed',
      detail: '@peer-project-d3',
      text: '发给 @peer-project-d3 的跨会话消息未送达',
    },
  );
  assert.equal(classifyPeerDeliveryText('Cross-session message is a normal topic here'), null);
  assert.equal(classifyPeerDeliveryText('Stop says: keep me'), null);
});

test('row and prompt readers only accept harness-injected delivery notices', () => {
  assert.deepEqual(readPeerDeliveryRow({ type: 'user', message: { content: EXPIRED_NOTICE } }), null);
  assert.deepEqual(readPeerDeliveryRow({ type: 'user', isMeta: true, message: { content: HELD_NOTICE } }), {
    action: 'hide',
  });
  assert.equal(readPeerDeliveryPrompt({ type: 'queued_command', prompt: 'hello' }), null);
  assert.deepEqual(
    readPeerDeliveryPrompt({ type: 'queued_command', prompt: HELD_NOTICE, isMeta: true, rowSource: 'harness' }),
    { action: 'hide' },
  );
  // A human queued command that happens to paste a notice prefix is user text.
  assert.equal(
    readPeerDeliveryPrompt({
      type: 'queued_command',
      prompt: EXPIRED_NOTICE,
      origin: { kind: 'human' },
      humanTurn: true,
    }),
    null,
  );
  const row = readPeerDeliveryRow({
    type: 'user',
    isMeta: true,
    turnOrigin: 'system',
    rowSource: 'harness',
    message: { content: [{ type: 'text', text: EXPIRED_NOTICE }] },
  });
  assert.equal(row?.action, 'notice');
});

test('task-notification wrapped model notices unwrap only harness delivery bodies', () => {
  const wrapped = `<task-notification>\n\n${EXPIRED_NOTICE}\n</task-notification>`;
  assert.equal(peerDeliveryNoticeText(wrapped), EXPIRED_NOTICE);
  assert.deepEqual(peerDeliveryNoticeText(`prefix\n${EXPIRED_NOTICE}`), null);
  assert.deepEqual(
    readPeerDeliveryPrompt({
      type: 'queued_command',
      prompt: wrapped,
      commandMode: 'task-notification',
      isMeta: true,
      rowSource: 'harness',
    }),
    { action: 'notice', code: 'peer_delivery_expired', text: '跨会话消息未送达：未获批准，已过期' },
  );
  assert.equal(
    readPeerDeliveryPrompt({ type: 'queued_command', prompt: wrapped, origin: { kind: 'human' }, humanTurn: true }),
    null,
  );
  const wrappedRow = readPeerDeliveryRow({
    type: 'user',
    isMeta: true,
    rowSource: 'harness',
    message: { content: `<task-notification>\n${EXPIRED_NOTICE}\n</task-notification>` },
  });
  assert.equal(wrappedRow?.action, 'notice');
  // A task report that quotes a delivery notice in <result> is not this row's lifecycle notice.
  const quoted = `<task-notification>\n<summary>report</summary>\n<result>\n${EXPIRED_NOTICE}\n</result>\n</task-notification>`;
  assert.equal(peerDeliveryNoticeText(quoted), null);
  assert.equal(
    readPeerDeliveryPrompt({
      type: 'queued_command',
      prompt: quoted,
      isMeta: true,
      rowSource: 'harness',
    }),
    null,
  );
});

const SESSION = 'peer-delivery-0001';
let seq = 0;
let previousUuid: string | undefined;

function row(value: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  const uuid = typeof value.uuid === 'string' ? value.uuid : undefined;
  const record = {
    sessionId: SESSION,
    cwd: '/private/tmp/hermit-peer-delivery',
    isSidechain: false,
    isMeta: false,
    timestamp: `2026-01-01T10:00:${String(seq).padStart(2, '0')}.000Z`,
    ...(previousUuid ? { parentUuid: previousUuid } : {}),
    ...value,
  };
  if (uuid) previousUuid = uuid;
  return record;
}

function user(uuid: string, content: unknown, promptId: string, extra: Record<string, unknown> = {}) {
  return row({ type: 'user', uuid, promptId, message: { role: 'user', content }, ...extra });
}

function assistant(uuid: string, text: string) {
  return row({
    type: 'assistant',
    uuid,
    message: { id: `msg-${uuid}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text }] },
  });
}

function system(uuid: string, subtype: string, extra: Record<string, unknown> = {}) {
  return row({ type: 'system', uuid, subtype, ...extra });
}

const metaNotice = (uuid: string, text: string, promptId: string) =>
  user(uuid, text, promptId, {
    isMeta: true,
    turnOrigin: 'system',
    rowSource: 'harness',
    promptSource: 'system',
  });

const queuedNotice = (uuid: string, text: string, sourceUuid: string) =>
  row({
    type: 'attachment',
    uuid,
    attachment: {
      type: 'queued_command',
      prompt: text,
      source_uuid: sourceUuid,
      isMeta: true,
      rowSource: 'harness',
    },
  });

const rows = [
  user('u1', '先看下项目', 'p1'),
  assistant('a1', '开始处理'),
  // Model-facing harness notices: intermediate and successful states stay hidden.
  metaNotice('d-held', HELD_NOTICE, 'p-h'),
  metaNotice('d-delivered', DELIVERED_NOTICE, 'p-d'),
  // Same expired event on both channels: the warning arrives first.
  system('i-expired', 'informational', { content: EXPIRED_WARNING, level: 'warning' }),
  metaNotice('d-expired', EXPIRED_NOTICE, 'p-e'),
  // Same denied event: the queued model notice arrives before the warning.
  queuedNotice('q-denied', DENIED_NOTICE, 'q-denied-src'),
  system('i-denied', 'informational', { content: DENIED_WARNING, level: 'warning' }),
  // Same dropped event: the older warning has no msg_id, only the recipient.
  system('i-drop', 'informational', { content: DROPPED_WARNING, level: 'warning' }),
  metaNotice('d-dropped', DROPPED_NOTICE, 'p-drop'),
  // A second dropped send to the same recipient and a different socket stays a separate notice.
  system('i-drop-2', 'informational', { content: DROPPED_WARNING, level: 'warning' }),
  metaNotice('d-dropped-2', DROPPED_NOTICE_SECOND, 'p-drop-2'),
  // A warning for an aggregated outcome pairs with its multi-id model notice.
  system('i-agg', 'informational', {
    content:
      "Cross-session messages (2) expired without approval (recipient: @peer-project-d3). They were never approved, so they weren't delivered.",
    level: 'warning',
  }),
  metaNotice(
    'd-agg',
    '[Cross-session delivery notice] Your messages to another session were not approved before expiry (recipient: uds:/tmp/cc-socks/2879.sock; msg_id: m-agg-1, m-agg-2). Not delivered to that session.',
    'p-agg',
  ),
  // A model notice with no warning row still becomes one notice.
  queuedNotice('q-refused', REFUSED_NOTICE, 'q-refused-src'),
  // Live/UI warning channel: intermediate held stays hidden, unrelated lines stay.
  system('i-held', 'informational', { content: HELD_WARNING, level: 'warning' }),
  system('i-stop', 'informational', { content: 'Stop says: keep me', level: 'notice' }),
  // A human queued command pasting the same prefix stays a user message.
  row({
    type: 'attachment',
    uuid: 'q-human',
    attachment: {
      type: 'queued_command',
      prompt: EXPIRED_NOTICE,
      source_uuid: 'u-steer',
      origin: { kind: 'human' },
      humanTurn: true,
    },
  }),
  // A real user typing the same prefix is still a user prompt.
  user('u-paste', HELD_NOTICE, 'p2'),
  assistant('a2', '好的'),
];

const file = path.join(projectDir, `${SESSION}.jsonl`);
fs.writeFileSync(file, `${rows.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

test('delivery failures become one warning notice per event and never user messages or turns', () => {
  const result = parseSessionFile(file, SESSION, true);
  const notices = result.items.filter((item): item is Extract<Item, { kind: 'notice' }> => item.kind === 'notice');
  assert.equal(notices.length, 7);
  assert.deepEqual(
    notices.slice(0, 5).map((item) => ({
      id: item.id,
      code: item.code,
      detail: item.detail,
      level: item.level,
      text: item.text,
    })),
    [
      {
        id: 'i-expired',
        code: 'peer_delivery_expired',
        detail: '@peer-project-d3',
        level: 'warning',
        text: '发给 @peer-project-d3 的跨会话消息未送达：未获批准，已过期',
      },
      {
        id: 'i-denied',
        code: 'peer_delivery_denied',
        detail: '@peer-project-d3',
        level: 'warning',
        text: '发给 @peer-project-d3 的跨会话消息未送达：对方用户已拒绝',
      },
      {
        id: 'i-drop',
        code: 'peer_delivery_dropped',
        detail: '@peer-project-d3',
        level: 'warning',
        text: '发给 @peer-project-d3 的跨会话消息未送达：对方会话已丢弃',
      },
      {
        id: 'i-drop-2',
        code: 'peer_delivery_dropped',
        detail: '@peer-project-d3',
        level: 'warning',
        text: '发给 @peer-project-d3 的跨会话消息未送达：对方会话已丢弃',
      },
      {
        id: 'i-agg',
        code: 'peer_delivery_expired',
        detail: '@peer-project-d3',
        level: 'warning',
        text: '发给 @peer-project-d3 的跨会话消息未送达：未获批准，已过期',
      },
    ],
  );
  const refused = notices[5]!;
  assert.equal(refused.id, 'q-refused');
  assert.equal(refused.code, 'peer_delivery_refused');
  assert.equal(refused.detail, undefined);
  assert.equal(refused.text, '跨会话消息未送达：对方会话不接收跨会话消息');
  assert.deepEqual(
    { id: notices[6]!.id, code: notices[6]!.code, level: notices[6]!.level, text: notices[6]!.text },
    { id: 'i-stop', code: undefined, level: 'info', text: 'Stop says: keep me' },
  );

  const users = result.items.filter((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user');
  assert.deepEqual(
    users.map((item) => [item.id, item.text]),
    [
      ['u1', '先看下项目'],
      ['u-steer', EXPIRED_NOTICE],
      ['u-paste', HELD_NOTICE],
    ],
  );
  assert.equal(result.summary.title, '先看下项目');
  assert.equal(result.summary.messageCount, 5);
  assert.deepEqual(
    result.turns.map((turn) => turn.id),
    ['u1', 'u-paste'],
  );
});

test('informational delivery warnings stay hidden from the live stream', () => {
  for (const content of [EXPIRED_WARNING, HELD_WARNING, DROPPED_WARNING]) {
    assert.equal(
      parseInformational(
        {
          type: 'system',
          subtype: 'informational',
          content,
          level: 'warning',
          uuid: 'i-live-warning',
        },
        'run-1',
      ),
      null,
    );
  }
});

const REAL_EXPIRED_NOTICE = [
  '[Cross-session delivery notice] Your message to another session was not approved before expiry',
  '(recipient: uds:/tmp/cc-socks/2879.sock; msg_id: cc56334f-7595-4665-b3c4-a4953760e576).',
  "Not delivered to that session's Claude, and nothing is waiting there. Do not wait for a reply,",
  "and do not resend unprompted: while the two sessions' permission modes differ a resend is only held again.",
  'Tell your user what was not delivered and why; send it again, edited if that helps, when they ask.',
].join(' ');

function writeTranscript(sessionId: string, entries: Record<string, unknown>[]): string {
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  return filePath;
}

test('real SDK transcripts with only a queued model notice stay one stable notice', () => {
  const sessionId = 'peer-delivery-sdk-0001';
  const noticeRowUuid = 'fbb95575-bb59-42d5-be04-af08551fede2';
  const base = { sessionId, cwd: '/private/tmp/hermit-peer-delivery', isSidechain: false };
  const entries = [
    {
      ...base,
      type: 'user',
      uuid: 'sdk-u1',
      promptId: 'sdk-p1',
      timestamp: '2027-01-02T07:21:00.000Z',
      message: { role: 'user', content: 'status?' },
    },
    {
      ...base,
      parentUuid: 'sdk-u1',
      type: 'assistant',
      uuid: 'sdk-a1',
      timestamp: '2027-01-02T07:21:05.000Z',
      message: {
        id: 'msg-sdk-a1',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
      },
    },
    {
      ...base,
      parentUuid: 'sdk-a1',
      type: 'attachment',
      uuid: noticeRowUuid,
      timestamp: '2027-01-02T07:22:00.713Z',
      entrypoint: 'sdk-ts',
      version: '2.1.332',
      attachment: {
        type: 'queued_command',
        prompt: REAL_EXPIRED_NOTICE,
        source_uuid: '083f6901-84f7-4007-b481-43da4517a248',
        delivery_id: 'b9efc0d4-abd6-4685-b9e5-659473d3e2bd',
        commandMode: 'prompt',
        rowSource: 'harness',
        timestamp: '2027-01-02T07:22:00.713Z',
        isMeta: true,
      },
    },
  ];
  const filePath = writeTranscript(sessionId, entries);
  for (let pass = 0; pass < 2; pass += 1) {
    const result = parseSessionFile(filePath, sessionId, true);
    const notices = result.items.filter((item): item is Extract<Item, { kind: 'notice' }> => item.kind === 'notice');
    assert.equal(notices.length, 1, 'no duplicate notice from the hidden live warning');
    assert.deepEqual(
      {
        id: notices[0]!.id,
        code: notices[0]!.code,
        detail: notices[0]!.detail,
        level: notices[0]!.level,
        text: notices[0]!.text,
      },
      {
        id: noticeRowUuid,
        code: 'peer_delivery_expired',
        detail: undefined,
        level: 'warning',
        text: '跨会话消息未送达：未获批准，已过期',
      },
    );
    assert.equal(
      result.items.filter((item) => item.kind === 'user').length,
      1,
      'the model notice is not a user message',
    );
  }
});

test('real SDK transcripts with only a meta model notice stay one stable notice', () => {
  const sessionId = 'peer-delivery-sdk-0002';
  const noticeRowUuid = '655f157b-ddb7-47b9-ac19-bc0e8b45eed1';
  const entries = [
    {
      sessionId,
      cwd: '/private/tmp/hermit-peer-delivery',
      isSidechain: false,
      type: 'user',
      uuid: 'sdk-m-u1',
      promptId: 'sdk-m-p1',
      timestamp: '2026-12-31T14:27:40.000Z',
      message: { role: 'user', content: 'status?' },
    },
    {
      sessionId,
      cwd: '/private/tmp/hermit-peer-delivery',
      isSidechain: false,
      parentUuid: 'sdk-m-u1',
      type: 'user',
      uuid: noticeRowUuid,
      promptId: 'sdk-m-p2',
      timestamp: '2026-12-31T14:27:50.394Z',
      entrypoint: 'sdk-ts',
      version: '2.1.332',
      isMeta: true,
      rowSource: 'harness',
      promptSource: 'system',
      turnOrigin: 'system',
      message: { role: 'user', content: EXPIRED_NOTICE },
    },
  ];
  const filePath = writeTranscript(sessionId, entries);
  const result = parseSessionFile(filePath, sessionId, true);
  const notices = result.items.filter((item): item is Extract<Item, { kind: 'notice' }> => item.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.id, noticeRowUuid);
  assert.equal(notices[0]!.code, 'peer_delivery_expired');
  assert.equal(notices[0]!.detail, undefined);
  assert.equal(result.items.filter((item) => item.kind === 'user').length, 1);
});

test('task-notification wrapped queued model notice becomes one notice keyed by its row', () => {
  const sessionId = 'peer-delivery-sdk-0003';
  const rowUuid = 'wrapped-drop-row';
  const entries = [
    {
      sessionId,
      cwd: '/private/tmp/hermit-peer-delivery',
      isSidechain: false,
      type: 'user',
      uuid: 'sdk-w-u1',
      promptId: 'sdk-w-p1',
      timestamp: '2027-01-02T07:30:00.000Z',
      message: { role: 'user', content: 'status?' },
    },
    {
      sessionId,
      cwd: '/private/tmp/hermit-peer-delivery',
      isSidechain: false,
      parentUuid: 'sdk-w-u1',
      type: 'attachment',
      uuid: rowUuid,
      timestamp: '2027-01-02T07:30:10.000Z',
      entrypoint: 'sdk-ts',
      version: '2.1.332',
      attachment: {
        type: 'queued_command',
        prompt: `<task-notification>\n\n${DROPPED_NOTICE}\n</task-notification>`,
        commandMode: 'task-notification',
        rowSource: 'harness',
        isMeta: true,
      },
    },
  ];
  const filePath = writeTranscript(sessionId, entries);
  const result = parseSessionFile(filePath, sessionId, true);
  const notices = result.items.filter((item): item is Extract<Item, { kind: 'notice' }> => item.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.deepEqual(
    { id: notices[0]!.id, code: notices[0]!.code, text: notices[0]!.text },
    { id: rowUuid, code: 'peer_delivery_dropped', text: '跨会话消息未送达：对方会话已丢弃' },
  );
  assert.equal(result.items.filter((item) => item.kind === 'user').length, 1);
});
