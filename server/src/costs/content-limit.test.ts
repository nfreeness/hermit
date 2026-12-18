import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A cost file that exceeds the parse worker's heap is skipped by its metadata
 * signature. The watchdog must not re-submit it every cycle; changing the
 * bytes makes it eligible again, and the source reports it as unreadable with
 * a content-limit error instead of pending forever.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-content-limit-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
// 24MB keeps headroom for the worker's module compilation under parallel test
// load; the 60k-row transcript still exceeds the limit and is skipped.
process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB = '24';
process.env.HERMIT_COST_WATCHDOG_MS = '100';
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-cost-limit');
fs.mkdirSync(projectsDir, { recursive: true });

const { getCostSummary, getCostStatus, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function writeTranscript(name: string, inputTokens: number): string {
  const now = new Date().toISOString();
  const rows = [
    { type: 'user', uuid: `${name}-u`, timestamp: now, cwd: '/tmp/cost-limit', message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: `${name}-a`,
      parentUuid: `${name}-u`,
      timestamp: now,
      cwd: '/tmp/cost-limit',
      message: {
        id: `msg_${name}`,
        model: 'claude-haiku-4-5',
        usage: { input_tokens: inputTokens, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(projectsDir, `${name}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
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
        cwd: '/tmp/cost-limit',
        message: { role: 'user', content: `message ${index}` },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

async function waitIdle(): Promise<void> {
  const deadline = Date.now() + 30_000;
  let status = await getCostStatus();
  while (status.state !== 'idle' && Date.now() < deadline) {
    await sleep(50);
    status = await getCostStatus();
  }
  assert.equal(status.state, 'idle', status.lastError?.message ?? 'indexer did not finish');
}

test('a content-limit cost file is skipped until its bytes change', async () => {
  writeTranscript('small-limit', 1_000_000);
  const heavy = writeHeavyTranscript('heavy-limit');

  const first = await getCostSummary({ kind: 'all', force: true });
  await waitIdle();
  assert.equal(first.totalMessages, 1);
  assert.equal(first.coverage.filesComplete, true);

  let status = await getCostStatus();
  assert.equal(status.files.total, 2);
  assert.equal(status.files.pending, 0);
  const source = status.sources.find((item) => item.id === 'claude-code');
  assert.ok(source, 'claude-code source status is present');
  assert.equal(source.files, 2);
  assert.equal(source.indexedFiles, 1);
  assert.equal(source.pendingFiles, 0);
  assert.equal(source.unreadableFiles, 1);
  assert.equal(source.lastError?.code, 'costs_source_content_limit');

  // Several watchdog periods must not resubmit the unchanged file or report
  // it as pending again.
  const stableAt = status.updatedAt;
  await sleep(450);
  status = await getCostStatus();
  assert.equal(status.state, 'idle');
  assert.equal(status.files.pending, 0);
  assert.equal(status.updatedAt, stableAt, 'watchdog retried an unchanged content-limit file');

  // Replacing the bytes clears the skip and indexes the file normally.
  writeTranscript('heavy-limit', 1_000_000);
  const changed = await getCostSummary({ kind: 'all', force: true });
  await waitIdle();
  assert.equal(changed.totalMessages, 2);
  status = await getCostStatus();
  const recovered = status.sources.find((item) => item.id === 'claude-code');
  assert.ok(recovered);
  assert.equal(recovered.unreadableFiles, 0);
  assert.equal(recovered.pendingFiles, 0);
  assert.equal(recovered.indexedFiles, 2);
  assert.equal(recovered.lastError, null);
  assert.ok(fs.existsSync(heavy));
});

test('deleting a skipped content-limit file clears the skip on the quiet watchdog pass', async () => {
  const heavy = writeHeavyTranscript('heavy-delete');
  await getCostSummary({ kind: 'all', force: true });
  await waitIdle();
  let status = await getCostStatus();
  let source = status.sources.find((item) => item.id === 'claude-code');
  assert.ok(source);
  assert.equal(source.files, 3);
  assert.equal(source.unreadableFiles, 1);
  assert.equal(source.pendingFiles, 0);

  fs.rmSync(heavy);
  const deadline = Date.now() + 5_000;
  let cleared = false;
  while (Date.now() < deadline) {
    status = await getCostStatus();
    source = status.sources.find((item) => item.id === 'claude-code');
    if (source && source.unreadableFiles === 0) {
      cleared = true;
      break;
    }
    await sleep(50);
  }
  assert.equal(cleared, true, 'watchdog did not clear the deleted skip');
  assert.ok(source);
  assert.equal(source.files, 2);
  assert.equal(source.pendingFiles, 0);
  assert.equal(source.lastError, null);
});
