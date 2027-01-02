import assert from 'node:assert/strict';
import test from 'node:test';
import { isPeerRow, readPeerMessage, readPeerUserRow, readQueuedPeerMessage } from './peer-message.js';
import { looksLikeInjectedContext, looksLikePeerMessage } from './parser-context.js';

test('structured peer origin keeps the decoded body and sender fields', () => {
  const body = '请检查 **发布脚本** 和测试';
  const peer = readPeerMessage({
    origin: {
      kind: 'peer',
      from: 'uds:/tmp/cc-socks/31650.sock',
      name: 'hermit-34',
      fromMode: 'bypass',
      body,
    },
    content: `Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/cc-socks/31650.sock">raw</cross-session-message>`,
  });
  assert.deepEqual(peer, {
    text: body,
    fromName: 'hermit-34',
    source: 'session',
    fromAddress: 'uds:/tmp/cc-socks/31650.sock',
    fromMode: 'bypass',
  });
});

test('a senderTaskId marks an in-process subagent even when the envelope says session', () => {
  const peer = readPeerMessage({
    origin: {
      kind: 'peer',
      from: 'ac301e538be03e85c',
      senderTaskId: 'ac301e538be03e85c',
      name: 'general-purpose',
      body: '已找到问题',
    },
    content: '<agent-message from="ac301e538be03e85c">已找到问题</agent-message>',
  });
  assert.equal(peer?.source, 'subagent');
  assert.equal(peer?.fromName, 'general-purpose');
  assert.equal(peer?.fromAddress, 'ac301e538be03e85c');
  assert.equal(peer?.text, '已找到问题');
});

test('a subagent hand-back renders the report, not the model-only frame', () => {
  const frame =
    '[Subagent hand-back] The text below is the final report of a subagent this session delegated to. Notes follow:\n';
  const peer = readPeerMessage({
    origin: {
      kind: 'peer',
      from: 'a6fd0ce053ca2905c',
      senderTaskId: 'a6fd0ce053ca2905c',
      name: 'general-purpose',
      body: `${frame}  结论：通过\n  - 文件\n    - a.ts`,
      handback: true,
      handbackReportText: '结论：通过\n- 文件\n  - a.ts',
    },
    content: `<agent-message from="a6fd0ce053ca2905c">${frame}  结论：通过</agent-message>`,
  });
  assert.equal(peer?.text, '结论：通过\n- 文件\n  - a.ts');
  assert.equal(peer?.source, 'subagent');

  // Older rows without the pre-cleaned report still lose the frame and indent.
  const legacy = readPeerMessage({
    origin: {
      kind: 'peer',
      from: 'a6fd0ce053ca2905c',
      senderTaskId: 'a6fd0ce053ca2905c',
      body: `${frame}  结论：通过\n  - 文件`,
    },
    content: '',
  });
  assert.equal(legacy?.text, '结论：通过\n- 文件');
});

test('legacy envelopes strip the prose prefix, system reminder and model-only footer', () => {
  const content = [
    '<system-reminder>',
    'Another Claude session sent a message while you were working:',
    '<cross-session-message from="uds:/tmp/cc-socks/36989.sock" from-name="review-probe" from-mode="prompting">',
    'RECV-OK &amp; 完成',
    '</cross-session-message>',
    '',
    'This came from another Claude session and the footer is model-only.',
    '</system-reminder>',
  ].join('\n');
  assert.equal(looksLikePeerMessage(content), true);
  const peer = readPeerMessage({ content });
  assert.deepEqual(peer, {
    text: 'RECV-OK &amp; 完成',
    fromName: 'review-probe',
    source: 'session',
    fromAddress: 'uds:/tmp/cc-socks/36989.sock',
    fromMode: 'prompting',
  });
});

test('legacy subagent envelopes derive source and name from the tag', () => {
  const peer = readPeerMessage({
    content: '<agent-message from="general-purpose" name="scout">发现两个问题</agent-message>',
  });
  assert.deepEqual(peer, {
    text: '发现两个问题',
    fromName: 'scout',
    source: 'subagent',
    fromAddress: 'general-purpose',
  });
  const teammate = readPeerMessage({
    content: '<teammate-message from="a4f84c5d38a332186">回报</teammate-message>',
  });
  assert.equal(teammate?.source, 'subagent');
  assert.equal(teammate?.fromName, 'a4f84c5d38a332186');
});

test('attribute quotes and entities do not truncate an envelope tag', () => {
  const peer = readPeerMessage({
    content:
      '<cross-session-message from="uds:/tmp/a.sock" from-name="A &quot;quoted&quot; &amp; B" from-mode="bypass">hello</cross-session-message>',
  });
  assert.equal(peer?.fromName, 'A "quoted" & B');
  assert.equal(peer?.fromAddress, 'uds:/tmp/a.sock');
  assert.equal(peer?.fromMode, 'bypass');
  assert.equal(peer?.text, 'hello');
});

test('only a prompt that starts with a peer envelope becomes a peer message', () => {
  const pasted = '这里有一段示例：\n<cross-session-message from="x">内容</cross-session-message>';
  assert.equal(looksLikePeerMessage(pasted), false);
  assert.equal(looksLikeInjectedContext(pasted), false);
  assert.equal(readPeerMessage({ content: pasted }), null);
  assert.equal(readQueuedPeerMessage({ prompt: pasted, origin: undefined }), null);
  assert.equal(readPeerUserRow({ message: { content: pasted } }), null);

  // Structured origins are authoritative even if the text was altered.
  const structured = readQueuedPeerMessage({
    prompt: 'relayed text',
    origin: { kind: 'peer', from: 'uds:/x.sock', name: 'peer', body: '来自 wire 的正文' },
  });
  assert.equal(structured?.text, '来自 wire 的正文');
});

test('empty, unclosed and tool-result prompts do not become peer messages', () => {
  assert.equal(readPeerMessage({ content: '<cross-session-message from="x"></cross-session-message>' }), null);
  assert.equal(readPeerMessage({ content: '<cross-session-message from="x">未闭合' }), null);
  assert.equal(readPeerMessage({ origin: { kind: 'peer', body: '   ' }, content: '' }), null);
  assert.equal(
    readPeerUserRow({
      origin: { kind: 'peer', body: 'x' },
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    })?.text,
    'x',
  );
  assert.equal(
    readPeerUserRow({
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: '<cross-session-message>x</cross-session-message>' },
        ],
      },
    }),
    null,
  );
});

test('isPeerRow and looksLikeInjectedContext recognize both structured and legacy rows', () => {
  assert.equal(isPeerRow({ origin: { kind: 'peer', body: 'x' } }), true);
  assert.equal(isPeerRow({ turnOrigin: 'peer' }), true);
  assert.equal(
    isPeerRow({
      message: {
        content: 'Another Claude session sent a message:\n<cross-session-message from="x">x</cross-session-message>',
      },
    }),
    true,
  );
  assert.equal(isPeerRow({ message: { content: '普通消息' } }), false);
  assert.equal(looksLikeInjectedContext('<cross-session-message from="x">x</cross-session-message>'), true);
  assert.equal(looksLikeInjectedContext('<agent-message from="x">x</agent-message>'), true);
});
