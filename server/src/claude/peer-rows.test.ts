import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Item } from '@hermit/protocol';

/**
 * Peer messages arrive in two transcript shapes: a queued_command attachment
 * folded into the running turn, or a meta user row that starts (or continues)
 * a model turn while the session is idle. Both become one `agent_message`
 * item, never user prompts, so counts, titles, prompts and search units stay
 * tied to what the reader actually typed.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-peer-rows-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-peer');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { buildViewGraph, invalidateSession, isPromptRow, parseForIndex, parseSessionFile } = await import('./parser.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'peer-fixture-0001';
let seq = 0;
let previousUuid: string | undefined;

function row(value: Record<string, unknown>): Record<string, unknown> {
  seq += 1;
  const uuid = typeof value.uuid === 'string' ? value.uuid : undefined;
  const record = {
    sessionId: SESSION,
    cwd: '/private/tmp/hermit-peer',
    isSidechain: false,
    isMeta: false,
    timestamp: `2026-01-01T10:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`,
    ...(previousUuid ? { parentUuid: previousUuid } : {}),
    ...value,
  };
  if (uuid) previousUuid = uuid;
  return record;
}

function user(uuid: string, content: unknown, promptId: string, extra: Record<string, unknown> = {}) {
  return row({
    type: 'user',
    uuid,
    promptId,
    message: { role: 'user', content },
    ...extra,
  });
}

function assistant(uuid: string, text: string) {
  return row({
    type: 'assistant',
    uuid,
    message: {
      id: `msg-${uuid}`,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
    },
  });
}

function system(uuid: string, subtype: string, extra: Record<string, unknown> = {}) {
  return row({ type: 'system', uuid, subtype, ...extra });
}

const QUEUED_SESSION_PROMPT = [
  'Another Claude session sent a message while you were working:',
  '<cross-session-message from="uds:/tmp/cc-socks/111.sock" from-name="hermit-34" from-mode="bypass">',
  '请顺便检查测试',
  '</cross-session-message>',
  '',
  'model-only footer',
].join('\n');

const IDLE_PEER_PROMPT = [
  'Another Claude session sent a message:',
  '<cross-session-message from="uds:/tmp/cc-socks/222.sock" from-name="hermit-99" from-mode="acceptEdits">',
  '帮我跑下单测',
  '</cross-session-message>',
  '',
  'model-only footer',
].join('\n');

const IDLE_SUBAGENT_PROMPT =
  '<agent-message from="general-purpose" name="scout">子代理汇报：发现两个问题</agent-message>';

const rows = [
  user('u1', '先看下项目', 'p1'),
  assistant('a1', '开始处理'),
  row({
    type: 'attachment',
    uuid: 'q1',
    parentUuid: 'a1',
    attachment: {
      type: 'queued_command',
      prompt: QUEUED_SESSION_PROMPT,
      source_uuid: 'peer-q1',
      origin: {
        kind: 'peer',
        from: 'uds:/tmp/cc-socks/111.sock',
        name: 'hermit-34',
        fromMode: 'bypass',
        body: '请顺便检查测试',
      },
      isMeta: true,
    },
  }),
  assistant('a2', '收到，继续处理'),
  // An idle peer message opens a turn of its own.
  user('u-peer2', IDLE_PEER_PROMPT, 'p-peer2', {
    isMeta: true,
    turnOrigin: 'peer',
    origin: {
      kind: 'peer',
      from: 'uds:/tmp/cc-socks/222.sock',
      name: 'hermit-99',
      fromMode: 'acceptEdits',
      body: '帮我跑下单测',
    },
  }),
  assistant('a3', '单测通过'),
  // Legacy envelope-only shape, without a structured origin.
  user('u-agent', IDLE_SUBAGENT_PROMPT, 'p-agent', { isMeta: true }),
  assistant('a4', '收到子代理汇报'),
  // A real prompt that merely quotes an envelope later on stays a user prompt.
  user('u-paste', '这里有一段示例：\n<cross-session-message from="x">内容</cross-session-message>', 'p-paste'),
  assistant('a5', '好的'),
  // Holds: only reader-facing outcomes become notices.
  system('h-expired', 'peer_message_hold', {
    hold_id: 'h1',
    state: 'dropped',
    outcome: 'expired',
    from: 'uds:/tmp/cc-socks/333.sock',
    from_name: 'hermit-7',
  }),
  system('h-mode', 'peer_message_hold', {
    hold_id: 'h2',
    state: 'held',
    cause: 'mode-mismatch',
    from: 'uds:/tmp/cc-socks/334.sock',
    from_name: 'hermit-8',
  }),
  system('h-no-mode', 'peer_message_hold', {
    hold_id: 'h3',
    state: 'held',
    cause: 'no-mode-asserted',
    from: 'uds:/tmp/cc-socks/335.sock',
    from_name: 'hermit-9',
  }),
  system('h-setting', 'peer_message_hold', {
    hold_id: 'h4',
    state: 'held',
    cause: 'explicit-setting',
    from: 'uds:/tmp/cc-socks/336.sock',
  }),
  system('h-queue', 'peer_message_hold', {
    hold_id: 'h5',
    state: 'held',
    from: 'uds:/tmp/cc-socks/337.sock',
    from_name: 'hermit-11',
  }),
];

const file = path.join(projectDir, `${SESSION}.jsonl`);
fs.writeFileSync(file, `${rows.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

function parsed() {
  invalidateSession(SESSION);
  return parseSessionFile(file, SESSION, true);
}

test('queued and idle peer rows become agent_message items, not user prompts', () => {
  const result = parsed();
  const peers = result.items.filter(
    (item): item is Extract<Item, { kind: 'agent_message' }> => item.kind === 'agent_message',
  );
  assert.equal(peers.length, 3);

  const [queued, idleSession, legacyAgent] = peers;
  assert.deepEqual(
    {
      id: queued?.id,
      turnId: queued?.turnId,
      text: queued?.text,
      fromName: queued?.fromName,
      source: queued?.source,
      fromAddress: queued?.fromAddress,
      fromMode: queued?.fromMode,
    },
    {
      id: 'peer-q1',
      turnId: 'u1',
      text: '请顺便检查测试',
      fromName: 'hermit-34',
      source: 'session',
      fromAddress: 'uds:/tmp/cc-socks/111.sock',
      fromMode: 'bypass',
    },
  );
  assert.equal(queued?.timestamp, '2026-01-01T10:00:03.000Z');
  assert.deepEqual(
    {
      id: idleSession?.id,
      turnId: idleSession?.turnId,
      text: idleSession?.text,
      fromName: idleSession?.fromName,
      source: idleSession?.source,
      fromAddress: idleSession?.fromAddress,
      fromMode: idleSession?.fromMode,
    },
    {
      id: 'u-peer2',
      turnId: 'u-peer2',
      text: '帮我跑下单测',
      fromName: 'hermit-99',
      source: 'session',
      fromAddress: 'uds:/tmp/cc-socks/222.sock',
      fromMode: 'acceptEdits',
    },
  );
  assert.equal(legacyAgent?.text, '子代理汇报：发现两个问题');
  assert.equal(legacyAgent?.source, 'subagent');
  assert.equal(legacyAgent?.fromName, 'scout');
  assert.equal(legacyAgent?.fromAddress, 'general-purpose');

  for (const peer of peers) {
    assert.ok(!peer.text.includes('<cross-session-message'));
    assert.ok(!peer.text.includes('<agent-message'));
    assert.ok(!peer.text.includes('model-only footer'));
  }

  const users = result.items.filter((item): item is Extract<Item, { kind: 'user' }> => item.kind === 'user');
  assert.deepEqual(
    users.map((item) => item.text),
    ['先看下项目', '这里有一段示例：\n<cross-session-message from="x">内容</cross-session-message>'],
  );
  assert.equal(result.summary.messageCount, 7);
  assert.equal(result.summary.title, '先看下项目');
});

test('idle peer messages open turns and queued peer messages stay in their turn', () => {
  const result = parsed();
  assert.deepEqual(
    result.turns.map((turn) => turn.id),
    ['u1', 'u-peer2', 'u-agent', 'u-paste'],
  );
  const queuedReply = result.items.find(
    (item) =>
      item.kind === 'assistant' &&
      item.blocks.some((block) => block.kind === 'text' && block.text === '收到，继续处理'),
  );
  assert.equal(queuedReply?.turnId, 'u1');
  const idleReply = result.items.find(
    (item) =>
      item.kind === 'assistant' && item.blocks.some((block) => block.kind === 'text' && block.text === '单测通过'),
  );
  assert.equal(idleReply?.turnId, 'u-peer2');
});

test('peer holds become coded notices, and a plain queued hold stays invisible', () => {
  const result = parsed();
  const notices = result.items.filter((item): item is Extract<Item, { kind: 'notice' }> => item.kind === 'notice');
  assert.deepEqual(
    notices.map((item) => [item.code, item.detail, item.level]),
    [
      ['peer_message_expired', 'hermit-7', 'warning'],
      ['peer_message_held_mode', 'hermit-8', 'warning'],
      ['peer_message_held_no_mode', 'hermit-9', 'warning'],
      ['peer_message_held_setting', 'uds:/tmp/cc-socks/336.sock', 'warning'],
    ],
  );
  const setting = notices[3];
  assert.equal(setting?.text, '来自 uds:/tmp/cc-socks/336.sock 的消息因跨会话消息设置被暂存，尚未送达');
  assert.ok(!JSON.stringify(result.items).includes('hermit-11'));
});

test('peer rows are not prompt rows and graph previews use the decoded body', () => {
  assert.equal(isPromptRow(rows[2]!), false);
  assert.equal(isPromptRow(rows[4]!), false);
  assert.equal(isPromptRow(rows[6]!), false);
  assert.equal(isPromptRow(rows[8]!), true);

  const graph = buildViewGraph(rows.map((entry, index) => ({ line: index + 1, row: entry })));
  assert.equal(graph.rows.get('q1')?.preview, '请顺便检查测试');
  assert.equal(graph.rows.get('q1')?.isPrompt, false);
  assert.equal(graph.rows.get('u-peer2')?.preview, '帮我跑下单测');
  assert.equal(graph.rows.get('u-peer2')?.isPrompt, false);
  assert.equal(graph.rows.get('u-agent')?.preview, '子代理汇报：发现两个问题');
  assert.equal(graph.rows.get('u-agent')?.isPrompt, false);
  assert.equal(graph.rows.get('u-paste')?.isPrompt, true);
});

test('the index parser extracts peer messages with the agent role', () => {
  invalidateSession(SESSION);
  const index = parseForIndex(file, SESSION, true);
  const units = index.units ?? [];
  const agentUnits = units.filter((unit) => unit.role === 'agent');
  assert.deepEqual(
    agentUnits.map((unit) => [unit.id, unit.itemId, unit.turnId, unit.text]),
    [
      ['agent:peer-q1', 'peer-q1', 'u1', '请顺便检查测试'],
      ['agent:u-peer2', 'u-peer2', 'u-peer2', '帮我跑下单测'],
      ['agent:u-agent', 'u-agent', 'u-agent', '子代理汇报：发现两个问题'],
    ],
  );
  assert.ok(!agentUnits.some((unit) => unit.text.includes('<cross-session-message')));
});
