import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-stream-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-stream');
fs.mkdirSync(projectDir, { recursive: true });

const {
  parseForIndex,
  parseSessionFile,
  invalidateSession,
  __setStreamThresholdForTests,
  __setBetweenPassHookForTests,
} = await import('./parser.js');
const { TranscriptChangedError, __resetSkippedLongLinesForTests, skippedLongLinesCount } = await import(
  '../transcript/read.js'
);
const { readModelStatus } = await import('../read-model/index.js');
const { selectTailWindow } = await import('../transcript/tail-window.js');

test.after(() => {
  __setStreamThresholdForTests(null);
  __setBetweenPassHookForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(id: string, content: string): string {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, content);
  return file;
}

function jsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function rowBase(type: string, uuid: string, timestamp: string, extra: Record<string, unknown> = {}) {
  return {
    type,
    sessionId: 's-stream',
    cwd: '/tmp/stream',
    uuid,
    timestamp,
    ...extra,
  };
}

function parityFixture(): string {
  const rows: string[] = [];
  const push = (value: unknown) => rows.push(jsonLine(value));
  push(
    rowBase('user', 'u1', '2026-10-31T10:00:00.000Z', {
      parentUuid: null,
      message: { role: 'user', content: 'first prompt' },
    }),
  );
  push(
    rowBase('assistant', 'a1', '2026-10-31T10:00:01.000Z', {
      parentUuid: 'u1',
      message: {
        id: 'm1',
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [
          { type: 'thinking', thinking: 'let me think' },
          { type: 'text', text: 'first reply' },
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a' } },
        ],
      },
    }),
  );
  push(
    rowBase('user', 'tr1', '2026-10-31T10:00:02.000Z', {
      parentUuid: 'a1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] },
    }),
  );
  // A split assistant message: two rows with the same message id.
  push(
    rowBase('assistant', 'a2a', '2026-10-31T10:00:03.000Z', {
      parentUuid: 'tr1',
      message: {
        id: 'm2',
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 20, output_tokens: 6 },
        content: [{ type: 'text', text: 'part one' }],
      },
    }),
  );
  push(
    rowBase('assistant', 'a2b', '2026-10-31T10:00:04.000Z', {
      parentUuid: 'a2a',
      message: {
        id: 'm2',
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 20, output_tokens: 6 },
        content: [{ type: 'text', text: 'part two' }],
      },
    }),
  );
  // Old branch, left inactive by the checkpoint below.
  push(
    rowBase('user', 'b1', '2026-10-31T10:00:05.000Z', {
      parentUuid: 'u1',
      message: { role: 'user', content: 'old branch' },
    }),
  );
  push(
    rowBase('assistant', 'b2', '2026-10-31T10:00:06.000Z', {
      parentUuid: 'b1',
      message: { id: 'm-old', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'old reply' }] },
    }),
  );
  push(
    rowBase('user', 'u2', '2026-10-31T10:00:07.000Z', {
      parentUuid: 'a2b',
      message: { role: 'user', content: 'second prompt' },
    }),
  );
  push(rowBase('last-prompt', 'lp', '2026-10-31T10:00:07.500Z', { leafUuid: 'u2', explicit: true }));
  push(rowBase('custom-title', 'ct', '2026-10-31T10:00:08.000Z', { customTitle: 'Stream Title' }));
  push(
    rowBase('permission-mode', 'pm', '2026-10-31T10:00:08.500Z', {
      permissionMode: 'plan',
    }),
  );
  push({
    type: 'attachment',
    uuid: 'g1',
    timestamp: '2026-10-31T10:00:09.000Z',
    attachment: { type: 'goal', goal: { condition: 'stream it', met: true } },
  });
  push(
    rowBase('assistant', 'side1', '2026-10-31T10:00:10.000Z', {
      isSidechain: true,
      parentUuid: null,
      message: { id: 'm-side', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'side chain' }] },
    }),
  );
  // A sidechain that is included when the parser asks for it.
  push(
    rowBase('assistant', 'side-main', '2026-10-31T10:00:10.500Z', {
      parentUuid: 'u2',
      message: { id: 'm-side-main', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'after side' }] },
    }),
  );
  rows.push('\n');
  rows.push('\r\n');
  rows.push('{not json\n');
  push(rowBase('system', 'sys-unknown', '2026-10-31T10:00:11.000Z', { subtype: 'stop_hook_summary' }));
  // A compact boundary after malformed lines: its line number must stay
  // aligned between the buffered and the streamed pass.
  push(
    rowBase('system', 'cb1', '2026-10-31T10:00:12.000Z', {
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 200 },
    }),
  );
  push(
    rowBase('user', 'u3', '2026-10-31T10:00:13.000Z', {
      parentUuid: 'side-main',
      message: { role: 'user', content: 'after compact' },
    }),
  );
  push(
    rowBase('user', 'big', '2026-10-31T10:00:14.000Z', {
      parentUuid: 'u3',
      message: { role: 'user', content: `big ${'x'.repeat(150_000)}` },
    }),
  );
  // Malformed trailing line without newline: skipped as a half-written row.
  rows.push('{"type":"assistant","uuid":"half"');
  return writeFile('parity', rows.join(''));
}

test('streamed index and detail parses match the buffered path', () => {
  const file = parityFixture();
  for (const collectText of [false, true]) {
    for (const includeSidechain of [false, true]) {
      __setStreamThresholdForTests(null);
      const buffered = parseForIndex(file, 'parity', collectText, includeSidechain);
      __setStreamThresholdForTests(0);
      const streamed = parseForIndex(file, 'parity', collectText, includeSidechain);
      assert.deepStrictEqual(
        {
          summary: streamed.summary,
          substantive: streamed.substantive,
          units: streamed.units,
          pulse: streamed.pulse,
        },
        {
          summary: buffered.summary,
          substantive: buffered.substantive,
          units: buffered.units,
          pulse: buffered.pulse,
        },
      );
      // The streamed parse snapshot must be keyed from the open descriptor.
      assert.match(streamed.key ?? '', /^\d/);
      assert.equal(streamed.skippedLongLines, undefined);
    }
  }
  for (const includeSidechain of [false, true]) {
    __setStreamThresholdForTests(null);
    invalidateSession('parity');
    const buffered = parseSessionFile(file, 'parity', true, includeSidechain);
    __setStreamThresholdForTests(0);
    invalidateSession('parity');
    const streamed = parseSessionFile(file, 'parity', true, includeSidechain);
    assert.deepStrictEqual(streamed, buffered);
  }
  __setStreamThresholdForTests(null);
});

test('an overlong line is skipped by the streaming reader without entering the parse', () => {
  const base = [
    rowBase('user', 'u1', '2026-10-31T11:00:00.000Z', { message: { role: 'user', content: 'before long line' } }),
    rowBase('system', 'cb', '2026-10-31T11:00:02.000Z', {
      subtype: 'compact_boundary',
      compactMetadata: { trigger: 'auto' },
    }),
    rowBase('user', 'u2', '2026-10-31T11:00:03.000Z', {
      parentUuid: 'u1',
      message: { role: 'user', content: 'after long line' },
    }),
  ];
  const withLong = writeFile(
    'overlong',
    `${jsonLine(base[0])}{"type":"user","message":"${'z'.repeat(17 * 1024 * 1024)}"}\n${jsonLine(base[1])}${jsonLine(base[2])}`,
  );
  const withoutLong = writeFile('overlong-base', base.map(jsonLine).join(''));
  __setStreamThresholdForTests(0);
  const streamed = parseForIndex(withLong, 'overlong', true);
  __setStreamThresholdForTests(null);
  const plain = parseForIndex(withoutLong, 'overlong-base', true);
  assert.equal(streamed.skippedLongLines, 1);
  assert.deepStrictEqual(streamed.summary.messageCount, plain.summary.messageCount);
  assert.deepStrictEqual(streamed.summary.preview, plain.summary.preview);
  assert.deepStrictEqual(streamed.units, plain.units);
  assert.deepStrictEqual(streamed.pulse, plain.pulse);
});

test('an overlong skipped streaming row marks the tail untracked even when the ring is not trimmed', () => {
  const giant = 'z'.repeat(17 * 1024 * 1024);
  const base = [
    rowBase('user', 'u1', '2026-10-31T12:00:00.000Z', {
      promptId: 'p1',
      message: { role: 'user', content: 'first prompt' },
    }),
    rowBase('assistant', 'a1', '2026-10-31T12:00:01.000Z', {
      parentUuid: 'u1',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'first answer' }] },
    }),
    rowBase('user', 'u2', '2026-10-31T12:00:02.000Z', {
      parentUuid: 'a1',
      promptId: 'p2',
      message: { role: 'user', content: 'second prompt' },
    }),
    rowBase('assistant', 'a2', '2026-10-31T12:00:03.000Z', {
      parentUuid: 'u2',
      message: { id: 'm2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'second answer' }] },
    }),
    rowBase('last-prompt', 'lp', '2026-10-31T12:00:04.000Z', { leafUuid: 'a2' }),
  ];
  const giantUserOpening = rowBase('user', 'u2', '2026-10-31T12:00:02.000Z', {
    parentUuid: 'a1',
    promptId: 'p2',
    message: { role: 'user', content: giant },
  });
  const giantSteeredUser = rowBase('user', 'u2-steer', '2026-10-31T12:00:02.500Z', {
    parentUuid: 'u2',
    promptId: 'p2',
    message: { role: 'user', content: giant },
  });
  const giantAssistant = rowBase('assistant', 'a2', '2026-10-31T12:00:03.000Z', {
    parentUuid: 'u2',
    message: { id: 'm2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: giant }] },
  });
  const variants: Array<{ name: string; lines: unknown[] }> = [
    { name: 'opening prompt', lines: [base[0], base[1], giantUserOpening, base[4]] },
    { name: 'steered prompt', lines: [base[0], base[1], base[2], giantSteeredUser, base[3], base[4]] },
    { name: 'assistant row', lines: [base[0], base[1], base[2], giantAssistant, base[4]] },
  ];
  __setStreamThresholdForTests(0);
  try {
    for (const variant of variants) {
      const id = `overlong-tail-${variant.name.replace(/\s+/g, '-')}`;
      const file = writeFile(id, variant.lines.map((line) => jsonLine(line)).join(''));
      const parsed = parseForIndex(file, id, true, false, 'appended-line', false, true);
      const tail = parsed.tail;
      assert.ok(tail, variant.name);
      if (!tail) continue;
      assert.equal(tail.ringTruncated, false, `${variant.name}: ring was not trimmed`);
      assert.equal(tail.untrackedTruncation, true, variant.name);
      const window = selectTailWindow(tail);
      assert.equal(window.ok, false, variant.name);
      if (!window.ok) {
        assert.equal(window.reason, 'incomplete', variant.name);
        assert.equal(window.detail, 'unproven-truncation', variant.name);
      }
    }
  } finally {
    __setStreamThresholdForTests(null);
  }
});

test('a snapshot parse rejects truncation and same-size rewrites between passes', () => {
  const file = parityFixture();
  __setStreamThresholdForTests(0);
  __setBetweenPassHookForTests((pathName) => {
    fs.truncateSync(pathName, 10);
  });
  assert.throws(() => parseForIndex(file, 'race-truncate', true), TranscriptChangedError);
  __setBetweenPassHookForTests(null);

  // Restore the fixture, then rewrite the same byte length between passes.
  writeFile('parity', '');
  const raceFile = parityFixture();
  const original = fs.readFileSync(raceFile);
  __setBetweenPassHookForTests((pathName) => {
    const replaced = Buffer.from(original);
    // Flip one character inside the first row without changing the length.
    const at = replaced.indexOf(0x66);
    if (at >= 0) replaced[at] = 0x67;
    fs.writeFileSync(pathName, replaced);
  });
  assert.throws(() => parseForIndex(raceFile, 'race-rewrite', true), TranscriptChangedError);
  __setBetweenPassHookForTests(null);
  __setStreamThresholdForTests(null);
});

test('a path replaced between passes still parses the opened inode', () => {
  const file = parityFixture();
  __setStreamThresholdForTests(0);
  __setBetweenPassHookForTests((pathName) => {
    const replacement = path.join(projectDir, 'replacement.jsonl');
    fs.writeFileSync(
      replacement,
      jsonLine(
        rowBase('user', 'new-u', '2026-10-31T12:00:00.000Z', { message: { role: 'user', content: 'replacement' } }),
      ),
    );
    fs.renameSync(replacement, pathName);
  });
  const first = parseForIndex(file, 'race-rename', true);
  __setBetweenPassHookForTests(null);
  __setStreamThresholdForTests(null);
  assert.ok(first.summary.preview?.startsWith('big x'));
  const second = parseForIndex(file, 'race-rename', true);
  assert.equal(second.summary.preview, 'replacement');
});

test('a large incremental append falls back to the streamed full parse', () => {
  const id = 'append-large';
  const file = writeFile(
    id,
    jsonLine(rowBase('user', 'u1', '2026-10-31T13:00:00.000Z', { message: { role: 'user', content: 'start' } })) +
      jsonLine(
        rowBase('assistant', 'a1', '2026-10-31T13:00:01.000Z', {
          parentUuid: 'u1',
          message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'reply' }] },
        }),
      ),
  );
  invalidateSession(id);
  __setStreamThresholdForTests(null);
  const first = parseSessionFile(file, id, true);
  assert.equal(first.summary.messageCount, 2);
  const appended = jsonLine(
    rowBase('user', 'u2', '2026-10-31T13:00:02.000Z', {
      parentUuid: 'a1',
      message: { role: 'user', content: 'y'.repeat(4 * 1024 * 1024 + 1024) },
    }),
  );
  fs.appendFileSync(file, appended);
  __setStreamThresholdForTests(0);
  const second = parseSessionFile(file, id, true);
  __setStreamThresholdForTests(null);
  assert.equal(second.summary.messageCount, 3);
  assert.equal(second.items.at(-1)?.kind, 'user');
});

test('a small append to a large detail parse matches a full parse', () => {
  const id = 'detail-append-equivalence';
  const file = path.join(projectDir, `${id}.jsonl`);
  const body = 'b'.repeat(8_000);
  let written = 0;
  let lastUuid: string | null = null;
  let timestamp = Date.parse('2026-10-31T15:00:00.000Z');
  const iso = () => {
    const value = new Date(timestamp).toISOString();
    timestamp += 1_000;
    return value;
  };
  const chunks: string[] = [];
  for (let turn = 0; written < 5 * 1024 * 1024; turn += 1) {
    const userUuid = `u-${turn}`;
    const userLine = jsonLine(
      rowBase('user', userUuid, iso(), {
        ...(lastUuid ? { parentUuid: lastUuid } : {}),
        promptId: `p-${turn}`,
        message: { role: 'user', content: `${turn} ${body}` },
      }),
    );
    const assistantUuid = `a-${turn}`;
    const assistantLine = jsonLine(
      rowBase('assistant', assistantUuid, iso(), {
        parentUuid: userUuid,
        message: {
          id: `m-${turn}`,
          model: 'claude-sonnet-5-5',
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [{ type: 'text', text: `reply ${turn} ${body}` }],
        },
      }),
    );
    chunks.push(userLine, assistantLine);
    written += Buffer.byteLength(userLine) + Buffer.byteLength(assistantLine);
    lastUuid = assistantUuid;
    if (chunks.length >= 64) {
      fs.appendFileSync(file, chunks.join(''));
      chunks.length = 0;
    }
  }
  if (chunks.length > 0) fs.appendFileSync(file, chunks.join(''));
  assert.ok(written > 4 * 1024 * 1024);
  const first = parseSessionFile(file, id, true);
  assert.ok(first.items.length > 2);
  const appendedUserUuid = 'u-appended';
  fs.appendFileSync(
    file,
    jsonLine(
      rowBase('user', appendedUserUuid, iso(), {
        parentUuid: lastUuid,
        promptId: 'p-appended',
        message: { role: 'user', content: 'appended prompt' },
      }),
    ) +
      jsonLine(
        rowBase('assistant', 'a-appended', iso(), {
          parentUuid: appendedUserUuid,
          message: {
            id: 'm-appended',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: 'text', text: 'appended reply' }],
          },
        }),
      ),
  );
  const incremental = parseSessionFile(file, id, true);
  invalidateSession(id);
  const fresh = parseSessionFile(file, id, true);
  assert.deepStrictEqual(incremental, fresh);
  assert.equal(incremental.summary.messageCount, fresh.summary.messageCount);
});

test('a detail parse retries once after a same-size rewrite restores mtime', () => {
  const id = 'detail-rewrite-once';
  const fixed = new Date('2026-10-31T14:00:00.000Z');
  const file = writeFile(
    id,
    jsonLine(rowBase('user', 'u1', '2026-10-31T14:00:01.000Z', { message: { role: 'user', content: 'old text' } })),
  );
  fs.utimesSync(file, fixed, fixed);
  const original = fs.readFileSync(file);
  const rewritten = Buffer.from(
    jsonLine(rowBase('user', 'u1', '2026-10-31T14:00:01.000Z', { message: { role: 'user', content: 'new text' } })),
  );
  assert.equal(rewritten.length, original.length);
  __setStreamThresholdForTests(0);
  invalidateSession(id);
  let hookCalls = 0;
  __setBetweenPassHookForTests((pathName) => {
    hookCalls += 1;
    if (hookCalls > 1) return;
    fs.writeFileSync(pathName, rewritten);
    fs.utimesSync(pathName, fixed, fixed);
  });
  const parsed = parseSessionFile(file, id, true);
  __setBetweenPassHookForTests(null);
  __setStreamThresholdForTests(null);
  assert.equal(hookCalls, 2, 'the change triggered one retry');
  assert.equal(parsed.items[0]?.kind === 'user' ? parsed.items[0].text : null, 'new text');
});

test('a detail parse propagates a second consecutive snapshot failure', () => {
  const id = 'detail-rewrite-twice';
  const fixed = new Date('2026-10-31T14:00:00.000Z');
  const file = writeFile(
    id,
    jsonLine(rowBase('user', 'u1', '2026-10-31T14:00:01.000Z', { message: { role: 'user', content: 'aaaa' } })),
  );
  fs.utimesSync(file, fixed, fixed);
  const rewrite = Buffer.from(
    jsonLine(rowBase('user', 'u1', '2026-10-31T14:00:01.000Z', { message: { role: 'user', content: 'bbbb' } })),
  );
  __setStreamThresholdForTests(0);
  invalidateSession(id);
  let hookCalls = 0;
  __setBetweenPassHookForTests((pathName) => {
    hookCalls += 1;
    fs.writeFileSync(pathName, rewrite);
    fs.utimesSync(pathName, fixed, fixed);
  });
  assert.throws(() => parseSessionFile(file, id, true), TranscriptChangedError);
  __setBetweenPassHookForTests(null);
  __setStreamThresholdForTests(null);
  assert.equal(hookCalls, 2);
});

test('a detail parse accepts a live append allowed by the prefix snapshot', () => {
  const id = 'detail-append';
  const file = writeFile(
    id,
    jsonLine(rowBase('user', 'u1', '2026-10-31T14:10:00.000Z', { message: { role: 'user', content: 'before' } })),
  );
  __setStreamThresholdForTests(0);
  invalidateSession(id);
  let appended = false;
  __setBetweenPassHookForTests((pathName) => {
    if (appended) return;
    appended = true;
    fs.appendFileSync(
      pathName,
      jsonLine(
        rowBase('user', 'u2', '2026-10-31T14:10:01.000Z', {
          parentUuid: 'u1',
          message: { role: 'user', content: 'during read' },
        }),
      ),
    );
  });
  const parsed = parseSessionFile(file, id, true);
  __setBetweenPassHookForTests(null);
  __setStreamThresholdForTests(null);
  assert.equal(parsed.summary.messageCount, 1);
  assert.equal(parsed.items[0]?.kind === 'user' ? parsed.items[0].text : null, 'before');
});

test('a detail stream parse logs skipped overlong lines and marks the model degraded', () => {
  const id = 'detail-overlong';
  const file = writeFile(
    id,
    `${jsonLine(
      rowBase('user', 'u1', '2026-10-31T16:00:00.000Z', { message: { role: 'user', content: 'before long line' } }),
    )}{"type":"user","message":"${'z'.repeat(17 * 1024 * 1024)}"}\n${jsonLine(
      rowBase('user', 'u2', '2026-10-31T16:00:01.000Z', {
        parentUuid: 'u1',
        message: { role: 'user', content: 'after long line' },
      }),
    )}`,
  );
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  __resetSkippedLongLinesForTests();
  __setStreamThresholdForTests(0);
  invalidateSession(id);
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  let parsed: ReturnType<typeof parseSessionFile>;
  try {
    parsed = parseSessionFile(file, id, true);
  } finally {
    console.warn = originalWarn;
    __setStreamThresholdForTests(null);
  }
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(skippedLongLinesCount(), 1);
  assert.equal(readModelStatus().degraded, true);
  const warning = warnings.find((args) => args[0] === '[transcript] 跳过长行');
  assert.ok(warning, 'expected a skipped-long-line warning');
  assert.equal((warning[1] as { scope?: string }).scope, 'sessionDetail');
  assert.equal((warning[1] as { skippedLongLines?: number }).skippedLongLines, 1);
  __resetSkippedLongLinesForTests();
});
