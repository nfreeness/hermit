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
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(path.join(projects, '-tmp-a'), { recursive: true });
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.CLAUDE_CONFIG_DIR = claude;

const {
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
