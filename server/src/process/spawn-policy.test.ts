import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAlive } from './tree.js';

/**
 * A Codex app-server is a transport, not the tree owner: shells it started
 * must outlive the turn. The Claude path keeps the old group reaping, so the
 * policy is per-spawner rather than a global switch.
 *
 * The state dir decides where the crash breadcrumb lives, and the registry
 * reads it at import time.
 */
const root = mkdtempSync(path.join(tmpdir(), 'hermit-spawn-policy-'));
process.env.HERMIT_STATE_DIR = root;

const { createClaudeSpawner } = await import('./claude-spawn.js');
const { list } = await import('./registry.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await delay(20);
  }
  return condition();
}

test('a non-reaping spawner stops the app-server but keeps its background child', async () => {
  const pidFile = path.join(root, 'grandchild.pid');
  // The parent starts a detached-ish background child of its own, then waits.
  const script = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.PID_FILE, String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const controller = new AbortController();
  const runId = 'run-policy';
  const spawner = createClaudeSpawner(
    { runId, sessionId: 'session-policy' },
    {},
    { killGroup: false, reapOnExit: false },
  );
  const child = spawner({
    command: process.execPath,
    args: ['-e', script],
    cwd: root,
    env: { ...process.env, PID_FILE: pidFile },
    signal: controller.signal,
  });
  const pid = (child as unknown as { pid?: number }).pid;
  assert.ok(pid);

  assert.ok(
    await waitFor(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')) > 0),
    'background child never started',
  );
  const grandchild = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(grandchild > 0);
  assert.ok(isAlive(grandchild));

  controller.abort();
  const handle = child as unknown as { exitCode: number | null; signalCode: string | null };
  assert.ok(await waitFor(() => handle.exitCode !== null || handle.signalCode !== null), 'app-server did not exit');

  // The direct child is the only thing this run owns.
  assert.equal(isAlive(pid), false);
  assert.equal(isAlive(grandchild), true, 'the app-server background child must survive the turn');
  // Its crash breadcrumb must not outlive it either.
  assert.equal(
    list().some((record) => record.id === `claude:${runId}:${pid}`),
    false,
  );

  try {
    process.kill(grandchild, 'SIGKILL');
  } catch {
    /* already gone */
  }
});
