import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AgentBackend } from '@hermit/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-index-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const claude = path.join(root, 'claude');
const projects = path.join(claude, 'projects');
const codex = path.join(root, 'codex');
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(path.join(projects, '-tmp-a'), { recursive: true });
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.CLAUDE_CONFIG_DIR = claude;
process.env.CODEX_HOME = codex;

const {
  __setCodexProbeExecutorForTests,
  applyTranscriptScan,
  currentIndexedFile,
  forgetSessionFile,
  indexedBackendOf,
  noteSessionFileEvent,
  noteSessionRecord,
  onSessionIndexChange,
  removeCandidate,
  requestSessionProbe,
  resetSessionIndex,
} = await import('./session-index.js');

test.after(() => {
  onSessionIndexChange(null);
  resetSessionIndex();
  fs.rmSync(root, { recursive: true, force: true });
});

interface ScanEntry {
  backend: AgentBackend;
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
}

function entry(backend: AgentBackend, id: string, file: string, mtimeMs: number, size = 10): ScanEntry {
  return { backend, id, file, mtimeMs, size };
}

function apply(
  files: ScanEntry[],
  options: {
    candidates?: ScanEntry[];
    unreadableDirs?: string[];
    readableBackends?: AgentBackend[];
    source?: 'reconcile' | 'write-through';
  } = {},
): { changed: number; updatedIds: string[] } {
  return applyTranscriptScan({
    source: options.source ?? 'reconcile',
    silent: true,
    result: {
      files,
      candidates: options.candidates ?? files,
      unreadableDirs: options.unreadableDirs ?? [],
      readableBackends: options.readableBackends ?? ['claude-code', 'codex'],
    },
  });
}

test('index tracks add, append, move, rename, fork, delete and clear', () => {
  resetSessionIndex();
  const fileA = path.join(projects, '-tmp-a', 's1.jsonl');
  const fileMoved = path.join(projects, '-tmp-b', 's1.jsonl');

  assert.equal(apply([entry('claude-code', 's1', fileA, 100, 10)]).changed, 1);
  assert.equal(currentIndexedFile('s1')?.file, fileA);

  // Appending changes the stat key without changing the selected path.
  apply([entry('claude-code', 's1', fileA, 150, 30)]);
  assert.equal(currentIndexedFile('s1')?.mtimeMs, 150);
  assert.equal(currentIndexedFile('s1')?.size, 30);

  // A rename/move replaces the selected path immediately.
  apply([entry('claude-code', 's1', fileMoved, 160, 30)]);
  assert.equal(currentIndexedFile('s1')?.file, fileMoved);

  // Write-through fork/rename does not wait for a watcher tick.
  const forkFile = path.join(projects, '-tmp-a', 'fork1.jsonl');
  noteSessionRecord({ id: 'fork1', backend: 'claude-code', file: forkFile, key: '200:12' });
  assert.equal(currentIndexedFile('fork1')?.file, forkFile);

  const renamedFile = path.join(projects, '-tmp-a', 'renamed.jsonl');
  noteSessionRecord({ id: 'renamed', backend: 'claude-code', file: renamedFile, key: '210:12' });
  assert.equal(currentIndexedFile('renamed')?.file, renamedFile);

  // Delete and clear are explicit removals.
  forgetSessionFile('fork1', 'claude-code');
  assert.equal(currentIndexedFile('fork1'), null);
  forgetSessionFile('renamed');
  assert.equal(currentIndexedFile('renamed'), null);

  // A full reconcile deletion drops the entry as well.
  apply([]);
  assert.equal(currentIndexedFile('s1'), null);
});

test('same-id copies pick the newest and fall back when it is deleted', () => {
  resetSessionIndex();
  const older = path.join(projects, '-tmp-a', 'dup.jsonl');
  const newer = path.join(projects, '-tmp-b', 'dup.jsonl');

  apply([entry('claude-code', 'dup', older, 100, 10), entry('claude-code', 'dup', newer, 200, 20)]);
  assert.equal(currentIndexedFile('dup')?.file, newer);

  apply([entry('claude-code', 'dup', older, 100, 10)]);
  assert.equal(currentIndexedFile('dup')?.file, older);

  // Deleting every copy removes the mapping; no stale path survives.
  apply([]);
  assert.equal(currentIndexedFile('dup'), null);
});

test('unreadable directories and backends preserve existing mappings', () => {
  resetSessionIndex();
  const dir = path.join(projects, '-tmp-a');
  const file = path.join(dir, 'keep.jsonl');
  apply([entry('claude-code', 'keep', file, 100, 10)]);

  // The backend is readable, but a subdirectory is not: files under it must
  // not be treated as deleted.
  apply([], { unreadableDirs: [dir] });
  assert.equal(currentIndexedFile('keep')?.file, file);

  // The entire backend being unreadable also keeps its previous mapping.
  apply([], { readableBackends: ['codex'], unreadableDirs: [projects] });
  assert.equal(currentIndexedFile('keep')?.file, file);

  // Once readable again a real deletion is applied.
  apply([]);
  assert.equal(currentIndexedFile('keep'), null);
});

test('missed watcher events are recovered by the next reconcile', async () => {
  resetSessionIndex();
  const dir = path.join(projects, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'watched.jsonl');
  fs.writeFileSync(file, '{}\n');

  // Watcher add then delete drives the mapping directly.
  await noteSessionFileEvent('claude-code', 'watched', file);
  assert.equal(currentIndexedFile('watched')?.file, file);
  removeCandidate('claude-code', 'watched', file);
  assert.equal(currentIndexedFile('watched'), null);

  // A watcher event missed while the file exists is picked up by reconcile.
  apply([]);
  assert.equal(currentIndexedFile('watched'), null);
  apply([entry('claude-code', 'watched', file, 500, 3)]);
  assert.equal(currentIndexedFile('watched')?.file, file);

  // The watcher reports the same file again without duplicating candidates.
  await noteSessionFileEvent('claude-code', 'watched', file);
  assert.equal(currentIndexedFile('watched')?.file, file);
});

test('codex archive, unarchive, revert, packed and delete keep one conversation', () => {
  resetSessionIndex();
  const live = '/codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-thread-1.jsonl';
  const archived = '/codex/archived_sessions/2026/01/02/rollout-2026-01-02T03-04-05-thread-1.jsonl';
  const packed = '/codex/archived_sessions/2026/01/02/rollout-2026-01-02T03-04-05-thread-1.jsonl.zst';
  const replacement = '/codex/sessions/2026/01/02/rollout-2026-01-02T04-05-06-thread-1_file2.jsonl';

  // Archive moves the selected path; unarchive moves it back.
  apply([entry('codex', 'thread-1', live, 100, 10)]);
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, live);
  apply([entry('codex', 'thread-1', archived, 110, 10)]);
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, archived);
  apply([entry('codex', 'thread-1', live, 120, 10)]);
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, live);

  // A revert replacement becomes the chain head while the old candidate stays.
  const both = [entry('codex', 'thread-1', live, 120, 10), entry('codex', 'thread-1', replacement, 130, 20)];
  apply([both[1]!], { candidates: both });
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, replacement);
  apply([both[0]!], { candidates: both });
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, live);

  // A packed archive is selected when it is the only copy.
  apply([entry('codex', 'thread-1', packed, 140, 8)], {
    candidates: [entry('codex', 'thread-1', live, 120, 10), entry('codex', 'thread-1', packed, 140, 8)],
  });
  assert.equal(currentIndexedFile('thread-1', 'codex')?.file, packed);

  // Deleting every copy clears the thread on the Codex backend only.
  apply([]);
  assert.equal(currentIndexedFile('thread-1', 'codex'), null);
});

test('probe coalesces, updates the index and re-evaluates listeners once', async () => {
  resetSessionIndex();
  const id = 'probe-hit';
  const file = path.join(projects, '-tmp-a', `${id}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  const changes: Array<{ sessionId: string; reason: string; fileChanged: boolean }> = [];
  onSessionIndexChange((change) => changes.push({ ...change }));

  // Before the probe completes the synchronous lookup is a fail-closed miss;
  // no backend is guessed.
  assert.equal(currentIndexedFile(id), null);
  assert.equal(indexedBackendOf(id), null);

  const first = requestSessionProbe(id, 'claude-code', { reason: 'test' });
  const second = requestSessionProbe(id, 'claude-code', { reason: 'test' });
  const [a, b] = await Promise.all([first, second]);
  assert.equal((a as { file: string }).file, file);
  assert.equal((b as { file: string }).file, file);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], {
    sessionId: id,
    backend: 'claude-code',
    reason: 'probe',
    fileChanged: true,
  });
  assert.equal(indexedBackendOf(id), 'claude-code');

  // A miss stays unknown: it must not be misclassified as Claude merely
  // because Claude was the backend that missed.
  const missing = await requestSessionProbe('probe-miss', 'claude-code', { throttle: false });
  assert.equal(missing, null);
  assert.equal(currentIndexedFile('probe-miss'), null);
  assert.equal(indexedBackendOf('probe-miss'), null);

  // Deleting the indexed file makes the next probe invalidate the path instead
  // of returning a stale file.
  fs.rmSync(file);
  const gone = await requestSessionProbe(id, 'claude-code', { throttle: false });
  assert.equal(gone, null);
  assert.equal(currentIndexedFile(id), null);
  onSessionIndexChange(null);
});

test('probe after deleting the newest copy selects the older copy, never the deleted path', async () => {
  resetSessionIndex();
  const id = 'probe-fallback';
  const dirA = path.join(projects, '-tmp-a');
  const dirB = path.join(projects, '-tmp-b');
  fs.mkdirSync(dirB, { recursive: true });
  const older = path.join(dirA, `${id}.jsonl`);
  const newer = path.join(dirB, `${id}.jsonl`);
  fs.writeFileSync(older, '{}\n');
  fs.writeFileSync(newer, '{}\n');
  const olderTime = new Date(1_700_000_000_000);
  const newerTime = new Date(1_700_000_100_000);
  fs.utimesSync(older, olderTime, olderTime);
  fs.utimesSync(newer, newerTime, newerTime);
  apply([
    entry('claude-code', id, older, olderTime.getTime(), 3),
    entry('claude-code', id, newer, newerTime.getTime(), 3),
  ]);
  assert.equal(currentIndexedFile(id)?.file, newer);

  fs.rmSync(newer);
  const probed = await requestSessionProbe(id, 'claude-code', { throttle: false });
  assert.equal((probed as { file: string }).file, older);
  assert.equal(currentIndexedFile(id)?.file, older);
  fs.rmSync(older);
});

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a hit does not throttle the next probe inside the miss window', async () => {
  resetSessionIndex();
  const id = 'probe-hit-window';
  const file = path.join(projects, '-tmp-a', `${id}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  const first = await requestSessionProbe(id, 'claude-code', { reason: 'test' });
  assert.equal((first as { file: string }).file, file);

  // A newer copy appears inside the 1.5s window; the probe must re-evaluate it.
  const dirB = path.join(projects, '-tmp-b');
  fs.mkdirSync(dirB, { recursive: true });
  const newer = path.join(dirB, `${id}.jsonl`);
  fs.writeFileSync(newer, '{}\n');
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(newer, future, future);
  const second = await requestSessionProbe(id, 'claude-code', { reason: 'test' });
  assert.equal((second as { file: string }).file, newer);
  assert.equal(currentIndexedFile(id)?.file, newer);
  fs.rmSync(file);
  fs.rmSync(newer);
});

test('a miss stays throttled briefly and retries after the window', async () => {
  resetSessionIndex();
  const id = 'probe-miss-window';
  const file = path.join(projects, '-tmp-a', `${id}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  assert.ok(await requestSessionProbe(id, 'claude-code', { reason: 'test' }));

  // Deleting the file and probing again must not be throttled by the prior hit.
  fs.rmSync(file);
  assert.equal(await requestSessionProbe(id, 'claude-code', { reason: 'test' }), null);
  assert.equal(currentIndexedFile(id), null);

  // Recreating the file inside the miss window stays throttled: no probe, no
  // index change.
  const changes: string[] = [];
  onSessionIndexChange((change) => changes.push(change.sessionId));
  fs.writeFileSync(file, '{}\n');
  assert.equal(await requestSessionProbe(id, 'claude-code', { reason: 'test' }), null);
  assert.equal(currentIndexedFile(id), null);
  assert.deepEqual(changes, []);

  // After the miss window the probe runs and finds the file again.
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  const retried = await requestSessionProbe(id, 'claude-code', { reason: 'test' });
  assert.equal((retried as { file: string }).file, file);
  assert.equal(currentIndexedFile(id)?.file, file);
  onSessionIndexChange(null);
  fs.rmSync(file);
});

test('a hit does not throttle a codex watcher probe inside the miss window', async () => {
  resetSessionIndex();
  const id = '11111111-2222-4333-8444-555555555555';
  const day = path.join(codex, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const live = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  fs.writeFileSync(live, '{}\n');
  const liveInfo = fs.statSync(live);
  apply([entry('codex', id, live, liveInfo.mtimeMs, liveInfo.size)], { readableBackends: ['codex'] });
  const hit = await requestSessionProbe(id, 'codex', { reason: 'test' });
  assert.equal((hit as { file: string }).file, live);

  // A revert replacement arrives by watcher while the hit is still fresh.
  const replacement = path.join(day, `rollout-2026-01-02T04-05-06-${id}_22222222-3333-4444-8555-666666666666.jsonl`);
  fs.writeFileSync(replacement, '{}\n');
  await noteSessionFileEvent('codex', id, replacement, 'watcher');
  await waitFor(() => currentIndexedFile(id, 'codex')?.file === replacement);
  assert.equal(currentIndexedFile(id, 'codex')?.file, replacement);
  fs.rmSync(live);
  fs.rmSync(replacement);
});

test('concurrent probes without a newer event coalesce into one probe', async () => {
  resetSessionIndex();
  const id = '33333333-4444-4555-8666-777777777777';
  const file = path.join(root, 'concurrent.jsonl');
  fs.writeFileSync(file, '{}\n');
  const info = fs.statSync(file);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __setCodexProbeExecutorForTests(async () => {
    calls += 1;
    await gate;
    return { file, mtimeMs: info.mtimeMs, size: info.size };
  });
  try {
    const first = requestSessionProbe(id, 'codex', { reason: 'first' });
    const second = requestSessionProbe(id, 'codex', { reason: 'second' });
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal((a as { file: string }).file, file);
    assert.equal((b as { file: string }).file, file);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls, 1);
    assert.equal(currentIndexedFile(id, 'codex')?.file, file);
  } finally {
    __setCodexProbeExecutorForTests(null);
    release();
    fs.rmSync(file);
  }
});

test('a watcher event during an in-flight probe schedules a follow-up probe', async () => {
  resetSessionIndex();
  const id = '44444444-5555-4666-8777-888888888888';
  const day = path.join(codex, 'sessions', '2026', '01', '03');
  fs.mkdirSync(day, { recursive: true });
  const live = path.join(day, `rollout-2026-01-03T03-04-05-${id}.jsonl`);
  const replacement = path.join(day, `rollout-2026-01-03T04-05-06-${id}_33333333-4444-4555-8666-777777777777.jsonl`);
  fs.writeFileSync(live, '{}\n');
  fs.writeFileSync(replacement, '{}\n');
  const liveInfo = fs.statSync(live);
  apply([entry('codex', id, live, liveInfo.mtimeMs, liveInfo.size)], { readableBackends: ['codex'] });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __setCodexProbeExecutorForTests(async () => {
    calls += 1;
    if (calls === 1) {
      await gate;
      return { file: live, mtimeMs: liveInfo.mtimeMs, size: liveInfo.size };
    }
    const info = await fs.promises.stat(replacement);
    return { file: replacement, mtimeMs: info.mtimeMs, size: info.size };
  });
  try {
    const first = requestSessionProbe(id, 'codex', { reason: 'initial' });
    // The watcher event lands after the in-flight probe started and before it
    // finishes; its scheduled probe coalesces into the in-flight promise.
    await noteSessionFileEvent('codex', id, replacement, 'watcher');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls, 1);
    release();
    const firstResult = await first;
    assert.equal((firstResult as { file: string }).file, live);
    await waitFor(() => calls === 2 && currentIndexedFile(id, 'codex')?.file === replacement);
    assert.equal(calls, 2);
    assert.equal(currentIndexedFile(id, 'codex')?.file, replacement);
  } finally {
    __setCodexProbeExecutorForTests(null);
    release();
    fs.rmSync(live);
    fs.rmSync(replacement);
  }
});

test('alternating backend misses keep independent throttle windows', async () => {
  resetSessionIndex();
  const id = 'missing-alternating-backends';
  let codexCalls = 0;
  __setCodexProbeExecutorForTests(async () => {
    codexCalls += 1;
    return null;
  });
  try {
    for (let round = 0; round < 3; round += 1) {
      assert.equal(await requestSessionProbe(id, 'claude-code', { reason: 'detail', throttle: true }), null);
      assert.equal(await requestSessionProbe(id, 'codex', { reason: 'detail', throttle: true }), null);
    }
    assert.equal(codexCalls, 1, 'codex miss is not re-probed by alternating claude requests');
    for (let repeat = 0; repeat < 4; repeat += 1) {
      await requestSessionProbe(id, 'codex', { reason: 'detail', throttle: true });
    }
    assert.equal(codexCalls, 1);
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await requestSessionProbe(id, 'codex', { reason: 'detail', throttle: true });
    assert.equal(codexCalls, 2, 'the codex throttle window opens again after 1.5s');
  } finally {
    __setCodexProbeExecutorForTests(null);
  }
});

test('an in-flight probe for another backend schedules a follow-up for the requested backend', async () => {
  resetSessionIndex();
  const id = 'cross-backend-in-flight';
  const claudeFile = path.join(projects, '-tmp-a', `${id}.jsonl`);
  fs.writeFileSync(claudeFile, '{}\n');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __setCodexProbeExecutorForTests(async () => {
    await gate;
    return null;
  });
  try {
    const codexProbe = requestSessionProbe(id, 'codex', { reason: 'codex-first' });
    const claudeProbe = requestSessionProbe(id, 'claude-code', { reason: 'claude-second' });
    release();
    await Promise.all([codexProbe, claudeProbe]);
    await waitFor(() => currentIndexedFile(id, 'claude-code')?.file === claudeFile);
    assert.equal(currentIndexedFile(id, 'claude-code')?.file, claudeFile);
  } finally {
    __setCodexProbeExecutorForTests(null);
    release();
    fs.rmSync(claudeFile);
  }
});
