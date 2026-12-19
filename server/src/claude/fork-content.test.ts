import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  hashRawFull,
  hashRawPrefix,
  normalizeForkContentRow,
  readForkRows,
  summarizeForkContent,
  summarizeForkFile,
  __forkContentHashCallsForTests,
  __resetForkContentHashCallsForTests,
} from './fork-content.js';

function lines(rows: Array<Record<string, unknown> | string>, trailingNewline = true): Buffer {
  const text = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n');
  return Buffer.from(trailingNewline ? `${text}\n` : text, 'utf8');
}

function contentRow(values: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'user',
    uuid: 'u1',
    parentUuid: 'p0',
    timestamp: '2026-01-01T00:00:00.000Z',
    sessionId: 's1',
    message: { role: 'user', content: 'hello' },
    ...values,
  };
}

test('readForkRows tracks valid rows and byte end offsets including newline or EOF', () => {
  const row1 = JSON.stringify(contentRow({ uuid: 'u1' }));
  const row2 = JSON.stringify(contentRow({ uuid: 'u2', type: 'assistant' }));
  const buffer = Buffer.from(`\n${row1}\nnot json\n${row2}`, 'utf8');
  const rows = readForkRows(buffer);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.line, 0);
  assert.equal(rows[0]!.endOffset, 1 + Buffer.byteLength(row1) + 1);
  assert.equal(rows[1]!.line, 1);
  assert.equal(rows[1]!.endOffset, buffer.length);
  assert.equal(buffer.subarray(rows[0]!.endOffset - 1, rows[0]!.endOffset).toString(), '\n');
});

test('hashRawPrefix is bounded by byte offset and hashRawFull hashes all bytes', () => {
  const buffer = lines([contentRow({ uuid: 'u1' }), contentRow({ uuid: 'u2' })], false);
  const rows = readForkRows(buffer);
  const firstEnd = rows[0]!.endOffset;
  assert.equal(hashRawPrefix(buffer, firstEnd).length, 64);
  assert.notEqual(hashRawPrefix(buffer, firstEnd), hashRawFull(buffer));
  assert.equal(hashRawPrefix(buffer, buffer.length), hashRawFull(buffer));
  assert.equal(hashRawPrefix(buffer, buffer.length + 100), hashRawFull(buffer));
});

test('metadata, system and sidechain rows are excluded; attachments are included', () => {
  const rows = [
    contentRow({ uuid: 'u1' }),
    { type: 'system', subtype: 'turn_duration', uuid: 's1' },
    { type: 'custom-title', customTitle: 'x', uuid: 't1' },
    { type: 'atis-latch', uuid: 't2' },
    contentRow({ uuid: 'side', isSidechain: true, message: { role: 'user', content: 'side' } }),
    { type: 'attachment', attachment: { type: 'file', path: '/tmp/a' }, rendered: 'file a' },
    contentRow({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', content: 'reply' } }),
  ];
  const summary = summarizeForkFile(lines(rows));
  assert.equal(summary.rowCount, 3);

  const withoutSidechain = summarizeForkFile(lines(rows.filter((row) => row.isSidechain !== true)));
  assert.deepEqual(summary, withoutSidechain);
  const withoutAttachment = summarizeForkFile(lines(rows.filter((row) => row.type !== 'attachment')));
  assert.notEqual(summary.digest, withoutAttachment.digest);
  assert.equal(withoutAttachment.rowCount, 2);
});

test('normalizer ignores remapped ids, timestamps and key order', () => {
  const original = [
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: 't1',
      sessionId: 's1',
      message: { role: 'user', content: 'hello' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: 't2',
      sessionId: 's1',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls', description: 'list' } },
          { type: 'text', text: 'running' },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'r1',
      parentUuid: 'a1',
      timestamp: 't3',
      sessionId: 's1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'ok' }] }],
      },
    },
  ];
  const fork = [
    {
      sessionId: 's2',
      forkedFrom: 's1',
      message: { content: 'hello', role: 'user' },
      timestamp: 'different',
      uuid: 'new-u1',
      type: 'user',
    },
    {
      type: 'assistant',
      uuid: 'new-a1',
      parentUuid: 'new-u1',
      message: {
        content: [
          { input: { description: 'list', command: 'ls' }, name: 'Bash', id: 'remapped-tool', type: 'tool_use' },
          { text: 'running', type: 'text' },
        ],
        role: 'assistant',
      },
    },
    {
      type: 'user',
      uuid: 'new-r1',
      message: {
        content: [{ tool_use_id: 'remapped-tool', type: 'tool_result', content: [{ text: 'ok', type: 'text' }] }],
        role: 'user',
      },
    },
  ];
  const a = summarizeForkFile(lines(original));
  const b = summarizeForkFile(lines(fork));
  assert.deepEqual(a, b);
  assert.equal(a.rowCount, 3);

  const added = summarizeForkFile(
    lines([...fork, { type: 'user', uuid: 'new-u2', message: { role: 'user', content: 'extra' } }]),
  );
  assert.notEqual(added.digest, a.digest);
  assert.equal(added.rowCount, 4);
});

test('parallel tool results preserve siblings and tool ids normalize by first reference', () => {
  const rows = [
    {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'b', name: 'B', input: {} },
          { type: 'tool_use', id: 'a', name: 'A', input: {} },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'r1',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'first' },
          { type: 'tool_result', tool_use_id: 'b', content: 'second' },
        ],
      },
    },
  ];
  const rowsReorderedIds = [
    {
      type: 'assistant',
      uuid: 'x1',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'b2', name: 'B', input: {} },
          { type: 'tool_use', id: 'a2', name: 'A', input: {} },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'x2',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a2', content: 'first' },
          { type: 'tool_result', tool_use_id: 'b2', content: 'second' },
        ],
      },
    },
  ];
  assert.deepEqual(summarizeForkFile(lines(rows)), summarizeForkFile(lines(rowsReorderedIds)));

  const normalized = normalizeForkContentRow(rows[1]!)!;
  const blocks = normalized.content as Array<{ t: string; ref: number }>;
  assert.deepEqual(
    blocks.map((block) => [block.t, block.ref]),
    [
      ['tool_result', 0],
      ['tool_result', 1],
    ],
  );
});

test('unknown blocks flatten non-identity fields in sorted order', () => {
  const row = {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'server_tool_use',
          name: 'web_search',
          input: { b: 1, a: 2 },
          uuid: 'drop-me',
          parentUuid: 'drop',
          timestamp: 'drop',
          z: undefined,
        },
      ],
    },
  };
  const normalized = normalizeForkContentRow(row)!;
  const blocks = normalized.content as Array<Record<string, unknown>>;
  assert.deepEqual(blocks[0], {
    t: 'server_tool_use',
    input: { a: 2, b: 1 },
    name: 'web_search',
  });
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 0 }], x: undefined }), '{"a":[2,{"c":0,"d":1}],"b":1}');
});

test('isMeta and empty/missing content normalize deterministically', () => {
  const meta = normalizeForkContentRow(contentRow({ isMeta: true, message: { role: 'user', content: 'injected' } }))!;
  assert.equal(meta.isMeta, true);
  assert.deepEqual(meta.content, { text: 'injected' });

  const empty = normalizeForkContentRow(contentRow({ message: { role: 'user' } }))!;
  assert.equal(empty.content, null);
});

test('summarizeForkContent bounds by valid row line and counts content rows only', () => {
  const rows = [
    contentRow({ uuid: 'u1' }),
    { type: 'system', subtype: 'turn_duration', uuid: 's1' },
    contentRow({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', content: 'done' } }),
    contentRow({ uuid: 'u2' }),
  ];
  const parsed = readForkRows(lines(rows));
  const prefix = summarizeForkContent(parsed, 2);
  assert.equal(prefix.rowCount, 2);
  const requested = summarizeForkContent(parsed, 1);
  assert.equal(requested.rowCount, 1);
  const full = summarizeForkContent(parsed);
  assert.equal(full.rowCount, 3);
  assert.notEqual(prefix.digest, full.digest);
  assert.deepEqual(prefix, summarizeForkContent(parsed, 2));
});

test('fork content hash counter counts helper calls', () => {
  __resetForkContentHashCallsForTests();
  assert.equal(__forkContentHashCallsForTests(), 0);
  summarizeForkFile(lines([contentRow()]));
  assert.equal(__forkContentHashCallsForTests(), 1);
  hashRawPrefix(lines([contentRow()]), 10);
  assert.equal(__forkContentHashCallsForTests(), 2);
  __resetForkContentHashCallsForTests();
  assert.equal(__forkContentHashCallsForTests(), 0);
});
