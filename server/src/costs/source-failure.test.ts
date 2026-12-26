import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A cost scan rejected by the worker pool (queue full here) is reported on the
 * source instead of falling back to a main-thread parse. The file stays
 * pending and the watchdog retries it on its next pass; a later success clears
 * the source error.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-source-failure-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_COST_LANE_WORKERS = '1';
process.env.HERMIT_COST_QUEUE_LIMIT = '1';
// Bounded queue rejection needs one active scan, one queued scan and a third
// rejected submission; small CI runners would otherwise serialize the pass.
process.env.HERMIT_COST_SCAN_CONCURRENCY = '4';
process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB = '24';
process.env.HERMIT_COST_WATCHDOG_MS = '2000';
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-cost-failure');
fs.mkdirSync(projectsDir, { recursive: true });

const { getCostSummary, getCostStatus, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function writeTranscript(name: string, inputTokens: number): string {
  const now = new Date().toISOString();
  const lines = [
    { type: 'user', uuid: `${name}-u`, timestamp: now, cwd: '/tmp/cost-failure', message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: `${name}-a`,
      parentUuid: `${name}-u`,
      timestamp: now,
      cwd: '/tmp/cost-failure',
      message: {
        id: `msg_${name}`,
        model: 'claude-haiku-4-5',
        usage: { input_tokens: inputTokens, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(projectsDir, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

function writeHeavyTranscript(name: string, rows = 60_000): string {
  const file = path.join(projectsDir, `${name}.jsonl`);
  const now = new Date().toISOString();
  const lines: string[] = [];
  for (let index = 0; index < rows; index += 1) {
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: `${name}-u${index}`,
        timestamp: now,
        cwd: '/tmp/cost-failure',
        message: { role: 'user', content: `message ${index}` },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function ageFiles(files: string[], ms: number): void {
  const stamp = new Date(Date.now() - ms);
  for (const file of files) fs.utimesSync(file, stamp, stamp);
}

test('a worker rejection is reported on the source and retried by the watchdog', async () => {
  const small = [writeTranscript('small-1', 1_000), writeTranscript('small-2', 1_000)];
  ageFiles(small, 60_000);
  // Two content-limit files occupy the single cost worker and its one queue
  // slot; the small files are rejected by the queue bound. Neither content
  // limit counts as a successful scan, so the source error is observable
  // after the pass settles instead of being cleared mid-pass.
  const heavy = [writeHeavyTranscript('heavy-1'), writeHeavyTranscript('heavy-2')];
  ageFiles(heavy, 30_000);

  await getCostStatus();
  const firstDeadline = Date.now() + 10_000;
  let status = await getCostStatus();
  while (
    !(
      status.state === 'idle' &&
      status.sources.some((item) => item.id === 'claude-code' && item.lastError?.code === 'costs_source_parse_failed')
    ) &&
    Date.now() < firstDeadline
  ) {
    await sleep(25);
    status = await getCostStatus();
  }
  let source = status.sources.find((item) => item.id === 'claude-code');
  assert.ok(source);
  assert.equal(status.state, 'idle');
  assert.equal(source.lastError?.code, 'costs_source_parse_failed');
  assert.equal(source.unreadableFiles, 2);
  assert.equal(source.pendingFiles, 2);
  assert.equal(source.indexedFiles, 0);

  // The watchdog retries unchanged pending files rejected by the pool.
  const deadline = Date.now() + 15_000;
  while (
    !(
      status.state === 'idle' &&
      status.sources.some((item) => item.id === 'claude-code' && item.indexedFiles === 2 && item.pendingFiles === 0)
    ) &&
    Date.now() < deadline
  ) {
    await sleep(100);
    status = await getCostStatus();
  }
  source = status.sources.find((item) => item.id === 'claude-code');
  assert.ok(source);
  assert.equal(source.lastError?.code, 'costs_source_content_limit');
  assert.equal(source.pendingFiles, 0);
  assert.equal(source.indexedFiles, 2);
  assert.equal(source.unreadableFiles, 2);
  const summary = await getCostSummary({ kind: 'all', force: true });
  assert.equal(summary.totalMessages, 2);
});
