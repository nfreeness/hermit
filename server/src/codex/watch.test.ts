import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-watch-'));
const previousHome = process.env.CODEX_HOME;

const { __resetCodexNamesForTests, setCodexNamesChangeListener } = await import('./rollout/names.js');
const { watchCodexSessions } = await import('./watch.js');

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test.after(() => {
  setCodexNamesChangeListener(null);
  __resetCodexNamesForTests();
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

test('writing session_index.jsonl in an existing CODEX_HOME refreshes names and notifies', async () => {
  const home = path.join(root, 'existing-home');
  fs.mkdirSync(home, { recursive: true });
  process.env.CODEX_HOME = home;
  __resetCodexNamesForTests();
  const notifications: string[][] = [];
  setCodexNamesChangeListener((ids) => notifications.push(ids));
  const stop = watchCodexSessions(() => {});
  try {
    fs.writeFileSync(
      path.join(home, 'session_index.jsonl'),
      `${JSON.stringify({ id: 'thread-watch', thread_name: '监听到的标题' })}\n`,
    );
    await waitFor(() => notifications.some((ids) => ids.includes('thread-watch')));
    assert.ok(notifications.some((ids) => ids.includes('thread-watch')));
  } finally {
    stop();
  }
});

test('a missing CODEX_HOME is retried with backoff before watching the index', async () => {
  const home = path.join(root, 'late-home');
  process.env.CODEX_HOME = home;
  __resetCodexNamesForTests();
  const notifications: string[][] = [];
  setCodexNamesChangeListener((ids) => notifications.push(ids));
  const stop = watchCodexSessions(() => {});
  try {
    fs.mkdirSync(home, { recursive: true });
    // The first attempt failed while the directory was missing; the backoff
    // retry runs after ~1s.
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    fs.writeFileSync(
      path.join(home, 'session_index.jsonl'),
      `${JSON.stringify({ id: 'thread-late', thread_name: '迟到目录的标题' })}\n`,
    );
    await waitFor(() => notifications.some((ids) => ids.includes('thread-late')));
    assert.ok(notifications.some((ids) => ids.includes('thread-late')));
  } finally {
    stop();
  }
});
