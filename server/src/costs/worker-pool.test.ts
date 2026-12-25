import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `scan.ts` resolves the transcript and state directories at import time, so
 * the sandbox is installed before the module graph loads. The worker thread
 * inherits `process.env`, which is what lets it find the same sandbox.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-pool-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const { claudeCodeSource } = await import('./sources/claude-code/index.js');
const { boundedTailInPool, indexInPool, scanInPool, shutdownScanPool } = await import('./worker-pool.js');

test.after(async () => {
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

function transcript(): string {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session-1.jsonl');
  const rows = [
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { content: '看看这个项目' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 56 },
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool_use', name: 'Read', input: {} },
          { type: 'tool_use', name: 'Bash', input: {} },
        ],
      },
    },
    {
      type: 'cost-state',
      startTime: 1761900000000,
      totalCostUSD: 0.25,
      modelUsage: {
        'claude-sonnet-5-5': {
          inputTokens: 12,
          outputTokens: 34,
          cacheReadInputTokens: 56,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          costUSD: 0.25,
        },
      },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function refFor(file: string) {
  const found = claudeCodeSource.discover().files.find((entry) => entry.path === file);
  assert.ok(found, 'the transcript is discovered');
  return found;
}

test('the worker parses exactly what the main thread parses', async () => {
  const file = transcript();
  const ref = refFor(file);

  // Cold: no cache exists yet, so this parse happens inside the worker.
  const pooled = await scanInPool('claude-code', ref);
  assert.equal(pooled?.events.length, 2);
  assert.deepEqual(pooled?.events[1]?.tools, ['Read', 'Bash']);
  assert.equal(pooled?.events[1]?.tokens.output, 34);
  assert.equal(pooled?.sessionCosts[0]?.totalUsd, 0.25);

  // There is no cache, so the main thread parses the same bytes from scratch.
  const main = await claudeCodeSource.parseFile(ref);
  assert.deepEqual(pooled, main);
});

test('the batch survives structured clone, which is how the worker returns it', async () => {
  const file = transcript();
  const batch = await claudeCodeSource.parseFile(refFor(file));
  assert.ok(batch);
  // A function or a getter would make `postMessage` throw and silently fall
  // back to parsing on the main thread at runtime.
  assert.doesNotThrow(() => structuredClone(batch));
});

test('an index job rejects instead of parsing on the main thread', async () => {
  const file = transcript();

  // Cold: the summary and text come out of the worker.
  const parsed = await indexInPool({ file, sessionId: 'session-1', collectText: true });
  assert.ok(parsed && !('ignored' in parsed) && !('missing' in parsed));
  assert.equal(parsed.summary.id, 'session-1');
  assert.ok(parsed.summary.messageCount > 0);
  assert.ok((parsed.units?.length ?? 0) > 0);

  await shutdownScanPool();
  await assert.rejects(indexInPool({ file, sessionId: 'session-1', collectText: false }), /index worker unavailable/);
  await assert.rejects(boundedTailInPool({ file, sessionId: 'session-1', priority: true }), /tail worker unavailable/);

  // The cost path also rejects; there is no main-thread parse fallback.
  await assert.rejects(scanInPool('claude-code', refFor(file)), /cost worker unavailable/);
});
