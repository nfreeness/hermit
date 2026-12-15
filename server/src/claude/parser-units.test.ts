import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The index parser keeps only a tail summary of the last item instead of the
 * full items array. Its search units must be identical to extracting units
 * from a detail parse, across placeholders, split assistant messages, recaps,
 * pending compaction markers and other store paths.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-units-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-units');
fs.mkdirSync(projectDir, { recursive: true });

const { parseForIndex, parseSessionFile, invalidateSession, __setStreamThresholdForTests } = await import(
  './parser.js'
);
const { extractUnits } = await import('../search/extract.js');

test.after(() => {
  __setStreamThresholdForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

type Row = Record<string, unknown>;

function buildFixture(id: string): string {
  const rows: Row[] = [];
  let previous: string | null = null;
  let seq = 0;
  const stamp = (): string => {
    seq += 1;
    return `2026-10-31T10:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`;
  };
  const pushConversation = (row: Row): string => {
    const uuid = String(row.uuid ?? `row-${rows.length}`);
    rows.push({
      sessionId: id,
      cwd: '/tmp/units',
      timestamp: stamp(),
      ...(previous ? { parentUuid: previous } : {}),
      ...row,
      uuid,
    });
    previous = uuid;
    return uuid;
  };
  const pushSide = (row: Row): void => {
    rows.push({
      sessionId: id,
      cwd: '/tmp/units',
      timestamp: stamp(),
      ...(previous ? { parentUuid: previous } : {}),
      ...row,
      uuid: typeof row.uuid === 'string' ? row.uuid : `side-${rows.length}`,
    });
  };
  const assistant = (uuid: string, messageId: string | undefined, content: unknown, extra: Row = {}): void => {
    pushConversation({
      type: 'assistant',
      uuid,
      ...extra,
      message: {
        ...(messageId ? { id: messageId } : {}),
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content,
      },
    });
  };
  const toolResult = (uuid: string, toolUseId: string, promptId?: string): void => {
    pushConversation({
      type: 'user',
      uuid,
      ...(promptId ? { promptId } : {}),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
      },
    });
  };

  pushConversation({
    type: 'user',
    uuid: 'u1',
    promptId: 'p1',
    message: { role: 'user', content: 'first  prompt\nwith lines' },
  });
  assistant('a1', 'm1', [
    { type: 'thinking', thinking: 'internal thoughts' },
    { type: 'text', text: 'reply one' },
    { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a' } },
  ]);
  toolResult('tr1', 't1', 'p1');

  // A split API message across rows.
  assistant('a2a', 'm2', [{ type: 'text', text: 'split part A' }]);
  assistant('a2b', 'm2', [
    { type: 'thinking', thinking: 'more thinking' },
    { type: 'text', text: 'split part B' },
  ]);

  // A plan placeholder breaks an otherwise split message.
  assistant('a3', 'm3', [
    { type: 'text', text: 'before plan' },
    {
      type: 'tool_use',
      id: 't-plan',
      name: 'mcp__ccd_turn__update_plan',
      input: { scope: 'scope', items: [{ content: 'step', status: 'pending' }] },
    },
  ]);
  assistant('a3b', 'm3', [{ type: 'text', text: 'after plan' }]);

  // A wrap_up placeholder breaks a split message.
  assistant('a4', 'm4', [
    { type: 'text', text: 'wrap before' },
    { type: 'tool_use', id: 't-wrap', name: 'mcp__ccd_turn__wrap_up', input: { recap: 'wrapped' } },
  ]);
  assistant('a4b', 'm4', [{ type: 'text', text: 'after wrap' }]);

  // A thinking-only row and a tool-only row still carry the message id for
  // later text rows of the same message.
  assistant('a5a', 'm5', [{ type: 'thinking', thinking: 'only thinking' }]);
  assistant('a5b', 'm5', [{ type: 'text', text: 'text after thinking only' }]);
  assistant('a6a', 'm6', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls' } }]);
  assistant('a6b', 'm6', [{ type: 'text', text: 'text after tool only' }]);
  toolResult('tr2', 't2', 'p1');

  // A tool result row is not stored as an item and does not break a split
  // assistant message.
  assistant('a7a', 'm7', [
    { type: 'text', text: 'before tool result' },
    { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/tmp/b' } },
  ]);
  toolResult('tr3', 't3', 'p1');
  assistant('a7b', 'm7', [{ type: 'text', text: 'after tool result' }]);

  // A question placeholder.
  assistant('a8', 'm8', [
    { type: 'text', text: 'question prompt' },
    {
      type: 'tool_use',
      id: 't-question',
      name: 'AskUserQuestion',
      input: { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'A' }] }] },
    },
    { type: 'text', text: 'question follow-up' },
  ]);

  // Plain string content and an empty-text assistant row.
  pushConversation({
    type: 'assistant',
    uuid: 'a9',
    message: { id: 'm9', model: 'claude-sonnet-5-5', content: 'string content reply' },
  });
  assistant('a10', 'm10', [{ type: 'text', text: '   ' }]);

  // Whitespace-only user prompt, array text, image-only user row.
  pushConversation({
    type: 'user',
    uuid: 'u2',
    promptId: 'p1',
    message: { role: 'user', content: '   ' },
  });
  pushConversation({
    type: 'user',
    uuid: 'u3',
    promptId: 'p1',
    message: { role: 'user', content: [{ type: 'text', text: 'array user text' }] },
  });
  pushConversation({
    type: 'user',
    uuid: 'u4',
    promptId: 'p1',
    message: {
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
        },
      ],
    },
  });

  // Recaps: only the newest survives in detail items; the units-only path
  // replaces the retained one in stream order.
  pushConversation({ type: 'user', uuid: 'u5', promptId: 'p2', message: { role: 'user', content: 'after recap one' } });
  pushSide({
    type: 'system',
    uuid: 'recap-1',
    subtype: 'away_summary',
    content: 'first recap (disable recaps in /config)',
  });
  pushConversation({ type: 'user', uuid: 'u6', promptId: 'p2', message: { role: 'user', content: 'between recaps' } });
  pushSide({ type: 'system', uuid: 'recap-2', subtype: 'away_summary', content: 'second recap' });
  pushConversation({ type: 'user', uuid: 'u7', promptId: 'p3', message: { role: 'user', content: 'after recap two' } });

  // Durable internal events and repeated identical rows.
  pushSide({ type: 'system', uuid: 'sys-1', subtype: 'stop_hook_summary', content: 'hook done' });
  pushSide({ type: 'system', uuid: 'sys-2', subtype: 'stop_hook_summary', content: 'hook done' });
  pushSide({ type: 'mode', uuid: 'mode-1', mode: 'plan' });
  pushSide({ type: 'attachment', uuid: 'att-1', attachment: { type: 'model', identity: { modelId: 'm-a' } } });

  // A slash command that is not /compact is a normal user item.
  pushConversation({
    type: 'user',
    uuid: 'u11',
    promptId: 'p7',
    message: { role: 'user', content: '<command-name>/model</command-name>' },
  });
  // A sidechain row must stay out of main units.
  pushSide({
    type: 'assistant',
    isSidechain: true,
    message: { id: 'm-side', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'side chain text' }] },
  });

  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

type CompactScenario = 'auto' | 'manual-command' | 'orphan' | 'assistant-flush';

function buildCompactionFixture(id: string, scenario: CompactScenario): string {
  const rows: Row[] = [];
  let previous: string | null = null;
  let seq = 0;
  const stamp = (): string => {
    seq += 1;
    return `2026-10-31T12:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`;
  };
  const push = (row: Row): string => {
    const uuid = String(row.uuid ?? `row-${rows.length}`);
    rows.push({
      sessionId: id,
      cwd: '/tmp/units',
      timestamp: stamp(),
      ...(previous ? { parentUuid: previous } : {}),
      ...row,
      uuid,
    });
    previous = uuid;
    return uuid;
  };
  const userRow = (uuid: string, promptId: string, content: string): void => {
    push({
      type: 'user',
      uuid,
      promptId,
      message: { role: 'user', content },
    });
  };
  const assistantRow = (uuid: string, messageId: string, text: string): void => {
    push({
      type: 'assistant',
      uuid,
      message: {
        id: messageId,
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: 'text', text }],
      },
    });
  };

  // A single boundary at the start of the file keeps every row active; the
  // boundary itself becomes the placeholder under test.
  const boundaryUuid = push({
    type: 'system',
    uuid: `compact-${scenario}`,
    subtype: 'compact_boundary',
    compactMetadata:
      scenario === 'auto'
        ? { trigger: 'auto', preTokens: 1000, postTokens: 200 }
        : { trigger: 'manual', preTokens: 1000, postTokens: 200 },
  });
  void boundaryUuid;
  if (scenario === 'auto') {
    userRow('u1', 'p1', 'after auto boundary');
    assistantRow('a1', 'm1', 'part A');
    assistantRow('a1b', 'm1', 'part B');
  } else if (scenario === 'manual-command') {
    userRow('u1', 'p1', '<command-name>/compact</command-name>');
    assistantRow('a1', 'm1', 'part A');
    assistantRow('a1b', 'm1', 'part B');
  } else if (scenario === 'orphan') {
    userRow('u1', 'p1', 'after orphan boundary');
  } else {
    assistantRow('a1', 'm1', 'part A');
    assistantRow('a1b', 'm1', 'part B');
  }

  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

test('units-only index units equal extractUnits over detail items in buffered and streamed parses', () => {
  const file = buildFixture('units-parity');
  const comparisons: unknown[] = [];
  for (const threshold of [null, 0]) {
    __setStreamThresholdForTests(threshold);
    invalidateSession('units-parity');
    const detail = parseSessionFile(file, 'units-parity', true);
    const expected = extractUnits(detail.items);
    const index = parseForIndex(file, 'units-parity', true);
    assert.equal(index.unitsTruncated, undefined);
    assert.equal(index.unitsDropped, undefined);
    assert.deepEqual(index.units, expected);
    // The placeholder paths must actually have been exercised.
    const ids = expected.map((unit) => unit.id);
    assert.ok(
      ids.includes('m2:0') && ids.includes('m2:1'),
      `split message merged: ${JSON.stringify(ids.slice(0, 20))} (${ids.length})`,
    );
    assert.ok(ids.includes('m5:0'), 'thinking-only row merges later text');
    assert.ok(ids.includes('m6:0'), 'tool-only row merges later text');
    assert.ok(ids.includes('m7:0') && ids.includes('m7:1'), 'tool result row does not break split');
    assert.equal(expected.filter((unit) => unit.role === 'recap').length, 1);
    assert.equal(expected.find((unit) => unit.role === 'recap')?.itemId, 'recap-recap-2');
    comparisons.push(index.units);
  }
  assert.deepEqual(comparisons[0], comparisons[1]);
});

test('units-only covers pending and immediate compaction placeholders', () => {
  const scenarios: {
    scenario: CompactScenario;
    kinds: string[];
    texts: string[];
  }[] = [
    { scenario: 'auto', kinds: ['compact', 'user', 'assistant'], texts: ['after auto boundary', 'part A', 'part B'] },
    { scenario: 'manual-command', kinds: ['user', 'compact', 'assistant'], texts: ['/compact', 'part A', 'part B'] },
    { scenario: 'orphan', kinds: ['compact', 'user'], texts: ['after orphan boundary'] },
    { scenario: 'assistant-flush', kinds: ['compact', 'assistant'], texts: ['part A', 'part B'] },
  ];
  for (const { scenario, kinds, texts } of scenarios) {
    const id = `units-compaction-${scenario}`;
    const file = buildCompactionFixture(id, scenario);
    let reference: unknown;
    for (const threshold of [null, 0]) {
      __setStreamThresholdForTests(threshold);
      invalidateSession(id);
      const detail = parseSessionFile(file, id, true);
      const expected = extractUnits(detail.items);
      const index = parseForIndex(file, id, true);
      assert.deepEqual(index.units, expected, `${scenario}: units match detail`);
      assert.deepEqual(
        detail.items.map((item) => item.kind),
        kinds,
        scenario,
      );
      assert.deepEqual(
        index.units?.map((unit) => unit.text),
        texts,
        scenario,
      );
      if (reference === undefined) reference = index.units;
      else assert.deepEqual(index.units, reference, `${scenario}: buffered and streamed match`);
    }
  }
});

test('the units-only path bounds a long session and reports the dropped middle', () => {
  const id = 'units-cap';
  const rows: Row[] = [];
  let previous: string | null = null;
  const block = 'z'.repeat(50_000);
  for (let i = 0; i < 25; i += 1) {
    const uuid = `u${i}`;
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: '/tmp/units',
      uuid,
      ...(previous ? { parentUuid: previous } : {}),
      timestamp: `2026-10-31T11:00:${String(i).padStart(2, '0')}.000Z`,
      promptId: `p${i}`,
      message: { role: 'user', content: `${String(i).padStart(2, '0')}:${block}` },
    });
    previous = uuid;
  }
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  let bufferedUnits: unknown;
  for (const threshold of [null, 0]) {
    __setStreamThresholdForTests(threshold);
    const index = parseForIndex(file, id, true);
    assert.ok(index.units);
    assert.equal(index.unitsTruncated, true);
    assert.ok((index.unitsDropped ?? 0) > 0);
    assert.equal(index.unitsDropped, 25 - index.units.length);
    assert.ok(index.units.reduce((sum, unit) => sum + unit.text.length, 0) <= 1_000_000);
    assert.equal(index.units[0]?.itemId, 'u0');
    assert.equal(index.units[index.units.length - 1]?.itemId, 'u24');
    if (bufferedUnits === undefined) bufferedUnits = index.units;
    else assert.deepEqual(index.units, bufferedUnits);
  }
  // Detail items are still complete; only search text is bounded.
  __setStreamThresholdForTests(null);
  invalidateSession(id);
  const detail = parseSessionFile(file, id, true);
  assert.ok(extractUnits(detail.items).length >= 24);
});
