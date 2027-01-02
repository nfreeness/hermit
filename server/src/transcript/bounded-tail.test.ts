import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bounded-tail-'));
process.env.HERMIT_STATE_DIR = stateDir;
test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const { parseClaudeBoundedTail } = await import('../claude/parser.js');
const { parseCodexBoundedTail } = await import('../codex/rollout/parse.js');
const { projectTail } = await import('./tail-projection.js');

const CWD = '/private/tmp/hermit-bounded-tail';

function summary(id: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: CWD,
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: 'claude-sonnet-5-5',
    permissionMode: null,
    costUsd: null,
    size: 1024,
  };
}

function claudeLines(
  turns: number,
  opts: {
    tailPromptAtEnd?: boolean;
    promptIdMode?: 'uuid' | 'none' | 'empty' | 'shared';
    assistantBytes?: number;
  } = {},
): string {
  const lines: string[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const u = `u${i}`;
    const a = `a${i}`;
    const promptMode = opts.promptIdMode ?? 'uuid';
    const promptId =
      promptMode === 'none' ? undefined : promptMode === 'empty' ? '' : promptMode === 'shared' ? 'prompt-shared' : u;
    lines.push(
      JSON.stringify({
        sessionId: 'claude-bounded',
        cwd: CWD,
        isSidechain: false,
        isMeta: false,
        type: 'user',
        uuid: u,
        ...(promptId !== undefined ? { promptId } : {}),
        ...(parent ? { parentUuid: parent } : {}),
        timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        message: { role: 'user', content: `question ${i} ${'q'.repeat(2048)}` },
      }),
    );
    lines.push(
      JSON.stringify({
        sessionId: 'claude-bounded',
        cwd: CWD,
        isSidechain: false,
        isMeta: false,
        type: 'assistant',
        uuid: a,
        parentUuid: u,
        timestamp: `2026-01-01T01:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        message: {
          id: `m${i}`,
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: `answer ${i} ${'r'.repeat(opts.assistantBytes ?? 6144)}` }],
        },
      }),
    );
    if (opts.tailPromptAtEnd !== false || i === 0) {
      lines.push(
        JSON.stringify({
          sessionId: 'claude-bounded',
          type: 'last-prompt',
          lastPrompt: 'x',
          leafUuid: a,
        }),
      );
    }
    parent = a;
  }
  return `${lines.join('\n')}\n`;
}

function write(name: string, text: string): string {
  const file = path.join(stateDir, name);
  fs.writeFileSync(file, text);
  return file;
}

test('a bounded Claude tail read matches the full parse window for a >4 MiB transcript', () => {
  const file = write('claude-large.jsonl', claudeLines(600));
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  const full = parseClaudeBoundedTail(file, 'claude-bounded', 64 * 1024 * 1024);
  assert.equal(full.ok, true);
  if (!full.ok) return;
  assert.equal(full.truncated, false);
  const bounded = parseClaudeBoundedTail(file, 'claude-bounded');
  assert.equal(bounded.ok, true);
  if (!bounded.ok) return;
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.metadataIncomplete, true);
  assert.ok(bounded.bytesRead <= 4 * 1024 * 1024);
  assert.ok(bounded.tail.ringTruncated);
  const fullProjected = projectTail({ summary: summary('claude-bounded'), tail: full.tail });
  const boundedProjected = projectTail({
    summary: summary('claude-bounded'),
    tail: bounded.tail,
    metadataIncomplete: true,
  });
  assert.equal(fullProjected.ok, true);
  assert.equal(boundedProjected.ok, true);
  if (!fullProjected.ok || !boundedProjected.ok) return;
  assert.deepEqual(
    boundedProjected.tail.items.map((item) => item.id),
    fullProjected.tail.items.map((item) => item.id),
  );
  assert.deepEqual(boundedProjected.tail.items, fullProjected.tail.items);
  assert.equal(boundedProjected.tail.before, fullProjected.tail.before);
  assert.equal(boundedProjected.tail.hasMoreBefore, fullProjected.tail.hasMoreBefore);
});

test('a bounded Claude suffix starting at an idle peer message keeps the peer turn', () => {
  const id = 'claude-bounded';
  const row = (value: Record<string, unknown>) =>
    JSON.stringify({ sessionId: id, cwd: CWD, isSidechain: false, ...value });
  const rows = [
    row({
      type: 'user',
      isMeta: false,
      uuid: 'u0',
      promptId: 'u0',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'old question' },
    }),
    row({
      type: 'assistant',
      isMeta: false,
      uuid: 'a0',
      parentUuid: 'u0',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        id: 'm0',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'old answer' }],
      },
    }),
    row({
      type: 'user',
      isMeta: true,
      uuid: 'p1',
      parentUuid: 'a0',
      promptId: 'p1',
      turnOrigin: 'peer',
      timestamp: '2026-01-01T00:00:02.000Z',
      origin: { kind: 'peer', from: 'uds:/tmp/other.sock', name: 'other', body: 'run tests' },
      message: {
        role: 'user',
        content: '<cross-session-message from="other">run tests</cross-session-message>',
      },
    }),
    row({
      type: 'assistant',
      isMeta: false,
      uuid: 'a1',
      parentUuid: 'p1',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'peer answer' }],
      },
    }),
    row({
      type: 'user',
      isMeta: false,
      uuid: 'u2',
      parentUuid: 'a1',
      promptId: 'u2',
      timestamp: '2026-01-01T00:00:04.000Z',
      message: { role: 'user', content: 'newer question' },
    }),
    row({
      type: 'assistant',
      isMeta: false,
      uuid: 'a2',
      parentUuid: 'u2',
      timestamp: '2026-01-01T00:00:05.000Z',
      message: {
        id: 'm2',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'newer answer' }],
      },
    }),
    row({ type: 'last-prompt', isMeta: false, lastPrompt: 'x', leafUuid: 'a2' }),
  ];
  const content = `${rows.join('\n')}\n`;
  const file = write('claude-peer-start.jsonl', content);
  const peerStart = content.indexOf(`${rows[2]}\n`);
  assert.ok(peerStart > 0);
  const maxBytes = Buffer.byteLength(content.slice(peerStart)) + 10;
  const bounded = parseClaudeBoundedTail(file, id, maxBytes);
  assert.equal(bounded.ok, true);
  if (!bounded.ok) return;
  assert.equal(bounded.truncated, true);
  const items = bounded.tail.items;
  assert.equal(items[0]?.kind, 'agent_message');
  assert.equal(items[0]?.id, 'p1');
  assert.equal(items[0]?.kind === 'agent_message' ? items[0].text : '', 'run tests');
  assert.deepEqual(
    items.map((item) => item.kind),
    ['agent_message', 'assistant', 'user', 'assistant'],
  );
});

test('a bounded Claude suffix certifies legacy promptId openings and rejects a steered opening', () => {
  for (const mode of ['none', 'empty'] as const) {
    const file = write(`claude-prompt-${mode}.jsonl`, claudeLines(600, { promptIdMode: mode }));
    const bounded = parseClaudeBoundedTail(file, 'claude-bounded');
    assert.equal(bounded.ok, true, `mode=${mode}`);
    if (bounded.ok) assert.equal(bounded.truncated, true);
  }
  const steered = write('claude-prompt-shared.jsonl', claudeLines(600, { promptIdMode: 'shared' }));
  const rejected = parseClaudeBoundedTail(steered, 'claude-bounded');
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.reason, 'uncertified');
    assert.equal(rejected.detail, 'prompt-start-unproven');
  }
});

test('a bounded Claude suffix with fewer visible rows than the old horizon still projects', () => {
  const file = write('claude-few-visible.jsonl', claudeLines(60, { assistantBytes: 70 * 1024 }));
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  const bounded = parseClaudeBoundedTail(file, 'claude-bounded');
  assert.equal(bounded.ok, true);
  if (!bounded.ok) return;
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.tail.visibleCount < 244);
  assert.ok(bounded.tail.ringTruncated);
  const projected = projectTail({
    summary: summary('claude-bounded'),
    tail: bounded.tail,
    metadataIncomplete: true,
  });
  assert.equal(projected.ok, true);
});

test('a bounded Claude read without a checkpoint or with a compaction seam is uncertified', () => {
  const noCheckpoint = write('claude-no-checkpoint.jsonl', claudeLines(600, { tailPromptAtEnd: false }));
  const first = parseClaudeBoundedTail(noCheckpoint, 'claude-bounded');
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.detail, 'checkpoint-outside-window');

  const seamFile = write(
    'claude-seam.jsonl',
    `${claudeLines(600).trimEnd()}\n${JSON.stringify({
      sessionId: 'claude-bounded',
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'seam',
      timestamp: '2026-01-01T02:00:00.000Z',
      compactMetadata: {},
    })}\n`,
  );
  const seam = parseClaudeBoundedTail(seamFile, 'claude-bounded');
  assert.equal(seam.ok, false);
  if (!seam.ok) assert.equal(seam.detail, 'compaction-seam');
});

function codexLines(turns: number, opts: { turnContext?: boolean } = {}): string {
  const rows: unknown[] = [
    {
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'codex-bounded', cwd: CWD, timestamp: '2026-01-01T00:00:00.000Z' },
    },
  ];
  for (let i = 0; i < turns; i += 1) {
    if (opts.turnContext !== false) {
      rows.push({
        timestamp: '2026-01-01T00:00:01.000Z',
        type: 'turn_context',
        payload: { turn_id: `turn-${i}`, cwd: CWD, model: 'gpt-test' },
      });
    }
    rows.push({
      timestamp: '2026-01-01T00:00:02.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: `turn-${i}`,
        item: {
          type: 'UserMessage',
          id: `u${i}`,
          content: [{ type: 'text', text: `question ${i} ${'q'.repeat(1024)}` }],
        },
      },
    });
    rows.push({
      timestamp: '2026-01-01T00:00:03.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: `turn-${i}`,
        item: { type: 'AgentMessage', id: `a${i}`, text: `answer ${i} ${'r'.repeat(3072)}` },
      },
    });
  }
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

test('a bounded Codex tail read certifies a large rollout suffix and rejects missing turn context', async () => {
  const file = write('codex-large.jsonl', codexLines(1300));
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  const bounded = await parseCodexBoundedTail(file, 'codex-bounded');
  assert.equal(bounded.ok, true);
  if (!bounded.ok) return;
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.metadataIncomplete, true);
  assert.ok(bounded.tail.ringTruncated);
  assert.ok(bounded.tail.visibleCount >= 244);
  const projected = projectTail({ summary: summary('codex-bounded'), tail: bounded.tail });
  assert.equal(projected.ok, true);
  if (projected.ok) assert.ok(projected.tail.items.length > 0);

  const noContext = write('codex-no-context.jsonl', codexLines(1300, { turnContext: false }));
  const uncertified = await parseCodexBoundedTail(noContext, 'codex-bounded');
  assert.equal(uncertified.ok, false);
  if (!uncertified.ok) assert.equal(uncertified.detail, 'turn-context-outside-window');
});
