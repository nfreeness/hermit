import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A watcher event can be dropped (network mount, editor save, fs.watch bug).
 * The indexer's quiet discovery pass must still pick the change up. The
 * interval is shortened here so the test does not wait for the real one.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-watchdog-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');
process.env.HERMIT_COST_WATCHDOG_MS = '150';

const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
fs.mkdirSync(projectsDir, { recursive: true });

const { getCostSummary, getCostStatus, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

function row(kind: 'user' | 'assistant', name: string, cwd: string): Record<string, unknown> {
  const base = { type: kind, uuid: `${kind}-${name}`, timestamp: new Date().toISOString(), cwd };
  if (kind === 'user') return { ...base, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
  return {
    ...base,
    message: {
      id: `msg_${name}`,
      model: 'claude-haiku-4-5',
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
      content: [{ type: 'text', text: 'ok' }],
    },
  };
}

function write(name: string, rows: Record<string, unknown>[]): string {
  const dir = path.join(projectsDir, `-tmp-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, rows.map((item) => `${JSON.stringify(item)}\n`).join(''));
  return file;
}

function summary(cwd: string) {
  return getCostSummary({ kind: 'all', projectPath: cwd });
}

async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const status = await getCostStatus();
  assert.fail(`${label} (state ${status.state}, pending ${status.files.pending})`);
}

test('a write without a watcher notification is picked up by the quiet pass', async () => {
  const cwd = '/repo/watchdog-append';
  const file = write('append', [row('user', 'w0', cwd), row('assistant', 'w1', cwd)]);
  // `totalMessages` counts assistant rows; the user row still creates an event.
  await until(async () => (await summary(cwd)).totalMessages === 1, 'initial row never appeared');

  fs.appendFileSync(file, `${JSON.stringify(row('assistant', 'w2', cwd))}\n`);

  // No notifyCostsChanged(): only the periodic discovery can see this row.
  await until(async () => (await summary(cwd)).totalMessages === 2, 'appended row never appeared');
});

test('a deletion without a watcher notification is picked up by the quiet pass', async () => {
  const cwd = '/repo/watchdog-delete';
  const file = write('delete', [row('user', 'd0', cwd), row('assistant', 'd1', cwd)]);
  await until(async () => (await summary(cwd)).totalMessages === 1, 'initial row never appeared');

  fs.rmSync(file);

  await until(async () => (await summary(cwd)).totalMessages === 0, 'deleted transcript never left the ledger');
});
