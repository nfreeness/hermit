import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RUNTIME_GC_LOCK_FILE, acquireRuntimeLock, releaseRuntimeLock } from '@hermit/runtime/gc';
import { host } from '../process/tree.js';
import { SupervisorGcLock, type GcLockLog } from './gc-lock.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = path.resolve(serverRoot, '..');
const workerPath = path.join(repoRoot, 'tests', 'fixtures', 'gcLockWorker.mjs');

interface LogEntry {
  level: string;
  event: string;
  data: Record<string, unknown>;
}

function makeLogger(): { log: GcLockLog; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    log: {
      logAlways(level, event, data) {
        entries.push({ level, event, data: data ?? {} });
      },
    },
  };
}

function makeRuntimeRoot(): string {
  const base = mkdtempSync(path.join(os.tmpdir(), 'hermit-gc-lock-'));
  const runtimeRoot = path.join(base, 'runtime');
  mkdirSync(path.join(runtimeRoot, '.locks'), { recursive: true });
  return runtimeRoot;
}

function lockFile(runtimeRoot: string): string {
  return path.join(runtimeRoot, '.locks', RUNTIME_GC_LOCK_FILE);
}

function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.ok(result.pid && result.pid > 0, 'dead pid helper must spawn');
  return result.pid;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), 'condition not reached in time');
}

interface WorkerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
}

function startWorker(args: string[]): { child: ChildProcess; result: Promise<WorkerResult>; out: () => string } {
  const child = spawn(process.execPath, ['--import', 'tsx', workerPath, ...args], {
    cwd: serverRoot,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk) => {
    out += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    err += String(chunk);
  });
  const result = new Promise<WorkerResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker timed out: ${args.join(' ')}\nout:\n${out}\nerr:\n${err}`));
    }, 20_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err });
    });
  });
  return { child, result, out: () => out };
}

function parseLine<T>(out: string, prefix: string): T | null {
  const line = out.split('\n').find((entry) => entry.startsWith(prefix));
  return line ? (JSON.parse(line.slice(prefix.length)) as T) : null;
}

async function runWorker(args: string[]): Promise<WorkerResult> {
  return startWorker(args).result;
}

/**
 * Start `count` real worker processes, release them together on a go file,
 * and only open the release gate after every worker either acquired the lock
 * or reported that it did not. The gate also exposes lock-file loss while a
 * winner holds the lock.
 */
async function raceWorkers(runtimeRoot: string, count = 2): Promise<WorkerResult[]> {
  const base = path.dirname(runtimeRoot);
  const goFile = path.join(base, 'go');
  const gateFile = path.join(base, 'gate');
  const handles = Array.from({ length: count }, () => startWorker(['race-gate', runtimeRoot, goFile, gateFile]));
  await waitFor(() => handles.every((handle) => handle.out().includes('__READY__')), 15_000);
  writeFileSync(goFile, 'go');
  await waitFor(
    () =>
      handles.every(
        (handle) =>
          handle.out().includes('__ACQUIRED__') ||
          handle.out().includes('__RESULT__') ||
          handle.child.exitCode !== null,
      ),
    15_000,
  );
  writeFileSync(gateFile, 'go');
  return Promise.all(handles.map((handle) => handle.result));
}

function lockPayloadFor(pid: number, nonce: string): string {
  return `${JSON.stringify({ pid, startedAt: new Date().toISOString(), nonce })}\n`;
}

function candidateNameFor(token: string, slot: number, pid: number, startedAtMs: number, nonce: string): string {
  return `.${RUNTIME_GC_LOCK_FILE}.reclaim.${token}.${slot}.${pid}.${startedAtMs}.${nonce}.lock`;
}

function assertSingleCleanWinner(results: WorkerResult[], locksDir: string): void {
  const winners = results.filter((result) => parseLine<{ acquired: boolean }>(result.out, '__ACQUIRED__'));
  assert.equal(winners.length, 1, `expected exactly one winner:\n${results.map((result) => result.out).join(' | ')}`);
  for (const result of results) assert.equal(result.code, 0, result.err);
  const winner = winners[0];
  assert.ok(winner);
  const winnerResult = parseLine<{ acquired: boolean; lockLost?: boolean; releaseResult?: string }>(
    winner.out,
    '__RESULT__',
  );
  assert.equal(winnerResult?.releaseResult, 'released', 'winner must release its own lock by nonce');
  assert.equal(winnerResult?.lockLost, false, 'winner lock file must never be removed or replaced while held');
  assert.deepEqual(readdirSync(locksDir), [], 'no lock or reclaim candidate may be left behind');
}

test('SupervisorGcLock acquires gc.lock (wx, 0600, pid/startedAt/nonce) and releases by nonce', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const { log, entries } = makeLogger();
  const processStartMs = Date.now() - process.uptime() * 1000;
  const lock = new SupervisorGcLock({ runtimeRoot, host, log });
  try {
    await lock.start();
    assert.equal(lock.held, true);
    const file = lockFile(runtimeRoot);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(raw.pid, process.pid);
    assert.equal(typeof raw.nonce, 'string');
    assert.ok((raw.nonce as string).length > 0);
    const startedAtMs = Date.parse(String(raw.startedAt));
    assert.ok(Number.isFinite(startedAtMs));
    assert.ok(startedAtMs >= processStartMs - 1000, 'startedAt must not predate process start');
    assert.deepEqual(
      entries.map((entry) => entry.event),
      ['gc_lock_acquired'],
    );
    assert.equal(entries[0]?.data.pid, process.pid);
    assert.equal(entries[0]?.data.result, 'acquired');

    assert.equal(await lock.release('server_stop'), true);
    assert.equal(existsSync(file), false);
    assert.equal(lock.held, false);
    const released = entries.find((entry) => entry.event === 'gc_lock_released');
    assert.equal(released?.data.reason, 'server_stop');
    assert.equal(released?.data.result, 'released');
    assert.equal(await lock.release('again'), false);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('live gc.lock is not stolen: start does not block, logs busy, retries until free', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const { log, entries } = makeLogger();
  const file = lockFile(runtimeRoot);
  const otherOwner = `${JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString(), nonce: 'other-nonce' })}\n`;
  writeFileSync(file, otherOwner, { mode: 0o600 });
  const lock = new SupervisorGcLock({ runtimeRoot, host, log, retryMs: 50 });
  try {
    const started = Date.now();
    await lock.start();
    assert.ok(Date.now() - started < 1_000, 'busy lock must not block startup');
    assert.equal(lock.held, false);
    assert.equal(readFileSync(file, 'utf8'), otherOwner, 'another owner alive lock is untouched');
    assert.equal(entries.filter((entry) => entry.event === 'gc_lock_busy').length, 1);
    assert.equal(entries[0]?.level, 'warn');
    assert.equal(entries[0]?.data.reason, 'lock_busy');
    assert.equal(entries[0]?.data.result, 'deferred');

    rmSync(file);
    await waitFor(() => lock.held);
    assert.equal(readFileSync(file, 'utf8').includes(`"pid":${process.pid}`), true);
    const acquired = entries.find((entry) => entry.event === 'gc_lock_acquired');
    assert.equal(acquired?.data.retried, true);
    await lock.release('test_done');
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('dead-pid and aged unverifiable locks are reclaimed; fresh unverifiable is kept', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const { log, entries } = makeLogger();
  try {
    writeFileSync(
      file,
      `${JSON.stringify({ pid: deadPid(), startedAt: new Date().toISOString(), nonce: 'dead-nonce' })}\n`,
      { mode: 0o600 },
    );
    const deadLock = new SupervisorGcLock({ runtimeRoot, host, log });
    await deadLock.start();
    assert.equal(deadLock.held, true);
    const owner = JSON.parse(readFileSync(file, 'utf8')) as { pid: number; nonce: string };
    assert.equal(owner.pid, process.pid);
    assert.notEqual(owner.nonce, 'dead-nonce');
    await deadLock.release('test_done');
    assert.equal(existsSync(file), false);

    // Fresh corrupt owner: not stolen, busy.
    writeFileSync(file, '{not json', { mode: 0o600 });
    const freshLock = new SupervisorGcLock({ runtimeRoot, host, log });
    await freshLock.start();
    assert.equal(freshLock.held, false);
    assert.equal(readFileSync(file, 'utf8'), '{not json');
    freshLock.stopRetrying();

    // Aged corrupt owner (>30min): stale reclaimed.
    const old = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(file, old, old);
    const aged = new SupervisorGcLock({ runtimeRoot, host, log });
    await aged.start();
    assert.equal(aged.held, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    await aged.release('test_done');
    assert.equal(
      entries.some((entry) => entry.event === 'gc_lock_acquired'),
      true,
    );
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('releaseRuntimeLock never deletes another nonce and reports missing', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  try {
    const handle = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.ok(handle);
    const foreign = `${JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString(), nonce: 'foreign' })}\n`;
    writeFileSync(file, foreign, { mode: 0o600 });
    assert.equal(releaseRuntimeLock(handle, host), 'not_owner');
    assert.equal(readFileSync(file, 'utf8'), foreign);
    rmSync(file);
    assert.equal(releaseRuntimeLock(handle, host), 'missing');
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('two real processes racing to acquire: exactly one owns the lock', async () => {
  const runtimeRoot = makeRuntimeRoot();
  try {
    const results = await raceWorkers(runtimeRoot);
    assertSingleCleanWinner(results, path.join(runtimeRoot, '.locks'));
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('two real processes racing to reclaim a dead-pid lock: exactly one wins and no reclaim residue is left', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  try {
    writeFileSync(file, lockPayloadFor(deadPid(), 'stale-race-nonce'), { mode: 0o600 });
    const results = await raceWorkers(runtimeRoot);
    assertSingleCleanWinner(results, path.join(runtimeRoot, '.locks'));
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('three real processes racing to reclaim a dead-pid lock: one winner, held lock never lost, no residue', async () => {
  for (let round = 0; round < 6; round += 1) {
    const runtimeRoot = makeRuntimeRoot();
    const file = lockFile(runtimeRoot);
    try {
      writeFileSync(file, lockPayloadFor(deadPid(), `stale-race-3-${round}`), { mode: 0o600 });
      const results = await raceWorkers(runtimeRoot, 3);
      assertSingleCleanWinner(results, path.join(runtimeRoot, '.locks'));
    } finally {
      rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
    }
  }
});

test('six real processes racing to reclaim a dead-pid lock: one winner, held lock never lost, no residue', async () => {
  for (let round = 0; round < 2; round += 1) {
    const runtimeRoot = makeRuntimeRoot();
    const file = lockFile(runtimeRoot);
    try {
      writeFileSync(file, lockPayloadFor(deadPid(), `stale-race-6-${round}`), { mode: 0o600 });
      const results = await raceWorkers(runtimeRoot, 6);
      assertSingleCleanWinner(results, path.join(runtimeRoot, '.locks'));
    } finally {
      rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
    }
  }
});

test('a live owner missing from a stale process snapshot is not reclaimed', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const foreign = lockPayloadFor(process.ppid, 'live-not-in-snapshot');
  try {
    writeFileSync(file, foreign, { mode: 0o600 });
    const handle = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, {
      waitMs: 0,
      snapshot: new Map(),
    });
    assert.equal(handle, null, 'a live lock owner must not be treated stale just because the snapshot missed it');
    assert.equal(readFileSync(file, 'utf8'), foreign, 'live lock must be untouched');
    assert.deepEqual(readdirSync(path.join(runtimeRoot, '.locks')), [RUNTIME_GC_LOCK_FILE]);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

function isRootUser(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function makeInjectedCreateFailureHost(
  lockPath: string,
  code = 'EROFS',
): { failingHost: typeof host; creates: () => number } {
  let creates = 0;
  const failingHost = {
    ...host,
    fs: {
      ...host.fs,
      openExclusive(file: string, _data?: string | Uint8Array, _options?: { mode?: number }): boolean {
        creates += 1;
        if (host.fs.fsPath(file) === host.fs.fsPath(lockPath) && existsSync(lockPath)) return false;
        const error = Object.assign(new Error(`injected ${code}`), { code });
        throw error;
      },
    },
  };
  return { failingHost, creates: () => creates };
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | '__timeout__'> {
  return Promise.race([
    promise,
    new Promise<'__timeout__'>((resolve) => setTimeout(() => resolve('__timeout__'), timeoutMs)),
  ]);
}

test('non-EEXIST create failure obeys waitMs without spinning and leaves no reclaim residue', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  try {
    const deadRaw = lockPayloadFor(deadPid(), 'stalekey123456');
    writeFileSync(file, deadRaw, { mode: 0o600 });
    const { failingHost, creates } = makeInjectedCreateFailureHost(file);
    const started = Date.now();
    const outcome = await settleWithin(
      acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, failingHost, { waitMs: 0 }),
      1_000,
    );
    const elapsed = Date.now() - started;
    assert.notEqual(outcome, '__timeout__', 'waitMs=0 must not spin on non-EEXIST create failures');
    assert.equal(outcome, null);
    assert.ok(elapsed < 800, `waitMs=0 must return promptly (took ${elapsed}ms)`);
    assert.ok(creates() <= 4, `create attempts must stay bounded (got ${creates()})`);

    const waitedStarted = Date.now();
    const waited = await settleWithin(
      acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, failingHost, { waitMs: 150 }),
      2_000,
    );
    const waitedElapsed = Date.now() - waitedStarted;
    assert.equal(waited, null);
    assert.ok(
      waitedElapsed >= 50 && waitedElapsed < 1_500,
      `waitMs>0 must poll until its deadline (got ${waitedElapsed}ms)`,
    );
    assert.deepEqual(readdirSync(locksDir), [RUNTIME_GC_LOCK_FILE], 'no claim or temporary file may be left behind');
    assert.equal(readFileSync(file, 'utf8'), deadRaw, 'stale lock must not be deleted or rewritten on create failure');
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('unwritable .locks with a stale lock returns within waitMs for waitMs 0 and >0', async (t) => {
  if (process.platform === 'win32' || isRootUser()) {
    t.skip('requires non-root POSIX directory permissions');
    return;
  }
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  const deadRaw = lockPayloadFor(deadPid(), 'stalekey123456');
  try {
    writeFileSync(file, deadRaw, { mode: 0o600 });
    chmodSync(locksDir, 0o555);
    const first = await settleWithin(
      acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 }).then((handle) => {
        handle?.release();
        return handle;
      }),
      1_500,
    );
    assert.notEqual(first, '__timeout__', 'waitMs=0 must not spin on an unwritable lock directory');
    assert.equal(first, null);
    const secondStarted = Date.now();
    const second = await settleWithin(
      acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 150 }),
      2_000,
    );
    const secondElapsed = Date.now() - secondStarted;
    assert.notEqual(second, '__timeout__', 'waitMs>0 must return by its deadline');
    assert.equal(second, null);
    assert.ok(secondElapsed >= 50 && secondElapsed < 1_500, `deadline poll expected (~150ms), took ${secondElapsed}ms`);
    chmodSync(locksDir, 0o755);
    assert.deepEqual(readdirSync(locksDir), [RUNTIME_GC_LOCK_FILE]);
    assert.equal(readFileSync(file, 'utf8'), deadRaw, 'stale lock must not be deleted when reclamation cannot write');
  } finally {
    chmodSync(locksDir, 0o755);
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('unreadable stale lock error obeys waitMs and never deletes the unreadable lock', async (t) => {
  if (process.platform === 'win32' || isRootUser()) {
    t.skip('requires non-root POSIX file permissions');
    return;
  }
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const deadRaw = lockPayloadFor(deadPid(), 'unreadable-stale-owner');
  try {
    writeFileSync(file, deadRaw, { mode: 0o600 });
    chmodSync(file, 0o000);
    const firstStarted = Date.now();
    const first = await settleWithin(acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 }), 1_000);
    const firstElapsed = Date.now() - firstStarted;
    assert.notEqual(first, '__timeout__', 'waitMs=0 must not spin on a read error');
    assert.equal(first, null);
    assert.ok(firstElapsed < 800, `waitMs=0 must return promptly (took ${firstElapsed}ms)`);
    assert.equal(existsSync(file), true, 'unreadable lock must not be treated as vanished or stale');

    const secondStarted = Date.now();
    const second = await settleWithin(
      acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 150 }),
      2_000,
    );
    const secondElapsed = Date.now() - secondStarted;
    assert.equal(second, null);
    assert.ok(secondElapsed >= 50 && secondElapsed < 1_500, `deadline poll expected (~150ms), took ${secondElapsed}ms`);
    chmodSync(file, 0o600);
    assert.equal(readFileSync(file, 'utf8'), deadRaw, 'unreadable lock must remain untouched');
    assert.deepEqual(readdirSync(path.join(runtimeRoot, '.locks')), [RUNTIME_GC_LOCK_FILE]);
  } finally {
    chmodSync(file, 0o600);
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('leftover legacy claim files and orphan reclaim temps are ignored and never block stale reclaim', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  const legacyClaim = path.join(locksDir, `.${RUNTIME_GC_LOCK_FILE}.reclaim.stalekey123456.lock`);
  const orphanTake = path.join(locksDir, `.${RUNTIME_GC_LOCK_FILE}.reclaim.crashed-reclaimer.lock`);
  try {
    writeFileSync(file, lockPayloadFor(deadPid(), 'stalekey123456'), { mode: 0o600 });
    writeFileSync(legacyClaim, lockPayloadFor(deadPid(), 'dead-claim-nonce'), { mode: 0o600 });
    writeFileSync(orphanTake, lockPayloadFor(process.ppid, 'displaced-live-nonce'), { mode: 0o600 });
    const handle = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.ok(handle, 'leftover reclaim files must not block stale reclamation');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    assert.equal(releaseRuntimeLock(handle, host), 'released');
    assert.deepEqual(
      readdirSync(locksDir).sort(),
      [path.basename(legacyClaim), path.basename(orphanTake)].sort(),
      'reclamation must ignore leftovers without creating fixed-name claims or temps',
    );
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('aged corrupt lock with leftover u<mtime> reclaim file is reclaimed without blocking', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  try {
    writeFileSync(file, '{not json', { mode: 0o600 });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(file, old, old);
    const mtimeMs = statSync(file).mtimeMs;
    const legacyClaim = path.join(locksDir, `.${RUNTIME_GC_LOCK_FILE}.reclaim.u${Math.floor(mtimeMs)}.lock`);
    writeFileSync(legacyClaim, lockPayloadFor(deadPid(), 'dead-claim-u'), { mode: 0o600 });
    const handle = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.ok(handle, 'aged corrupt lock must be reclaimed even with a leftover reclaim file');
    assert.equal(releaseRuntimeLock(handle, host), 'released');
    assert.deepEqual(readdirSync(locksDir), [path.basename(legacyClaim)]);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('dead reclaim candidates are ignored and cleaned; a live lower-slot candidate blocks reclaim', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  try {
    // Dead candidate for the same stale instance: ignored and cleaned up.
    writeFileSync(file, lockPayloadFor(deadPid(), 'dead-cand-owner'), { mode: 0o600 });
    const deadCandidate = path.join(
      locksDir,
      candidateNameFor('o_dead-cand-owner', 1, deadPid(), Date.now() - 60_000, 'deadcandidate'),
    );
    writeFileSync(deadCandidate, lockPayloadFor(deadPid(), 'deadcandidate'), { mode: 0o600 });
    const handle = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.ok(handle, 'a dead reclaim candidate must never block stale reclaim');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    assert.equal(releaseRuntimeLock(handle, host), 'released');
    assert.deepEqual(readdirSync(locksDir), [], 'dead candidate must be cleaned during reclaim');

    // A live candidate in a lower slot wins the election; we must not touch the lock.
    const liveRaw = lockPayloadFor(deadPid(), 'live-cand-owner');
    writeFileSync(file, liveRaw, { mode: 0o600 });
    const liveCandidate = path.join(
      locksDir,
      candidateNameFor('o_live-cand-owner', 1, process.ppid, Date.now(), 'livecandidate'),
    );
    writeFileSync(liveCandidate, lockPayloadFor(process.ppid, 'livecandidate'), { mode: 0o600 });
    const blocked = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.equal(blocked, null, 'another process holds the lowest live reclaim slot');
    assert.equal(readFileSync(file, 'utf8'), liveRaw, 'stale lock must stay until the elected reclaimer acts');
    assert.deepEqual(readdirSync(locksDir).sort(), [path.basename(liveCandidate), RUNTIME_GC_LOCK_FILE].sort());

    rmSync(liveCandidate);
    const after = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    assert.ok(after, 'reclaim must proceed once the live candidate is gone');
    assert.equal(releaseRuntimeLock(after, host), 'released');
    assert.deepEqual(readdirSync(locksDir), []);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('real worker and GC round recover a dead lock with aged legacy claim residue', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hermit-gc-lock-legacy-'));
  const runtimeRoot = path.join(home, 'runtime');
  const locksDir = path.join(runtimeRoot, '.locks');
  mkdirSync(locksDir, { recursive: true });
  const file = lockFile(runtimeRoot);
  const legacyClaim = path.join(locksDir, `.${RUNTIME_GC_LOCK_FILE}.reclaim.stale-dead-claim.lock`);
  const seed = (): void => {
    writeFileSync(file, lockPayloadFor(deadPid(), 'stale-dead-claim'), { mode: 0o600 });
    writeFileSync(legacyClaim, lockPayloadFor(deadPid(), 'dead-claim-for-worker'), { mode: 0o600 });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(legacyClaim, old, old);
  };
  try {
    seed();
    const gc = await runWorker(['gc', home]);
    assert.equal(gc.code, 0, gc.err);
    assert.equal(parseLine<{ skipped: string | null }>(gc.out, '__RESULT__')?.skipped, null);
    assert.deepEqual(readdirSync(locksDir), [], 'GC round must reclaim the lock and clean aged stale residue');
    assert.equal(existsSync(file), false);

    seed();
    const tried = await runWorker(['try', runtimeRoot]);
    assert.equal(tried.code, 0, tried.err);
    const result = parseLine<{ acquired: boolean; releaseResult?: string }>(tried.out, '__RESULT__');
    assert.equal(result?.acquired, true);
    assert.equal(result?.releaseResult, 'released');
    assert.deepEqual(
      readdirSync(locksDir),
      [path.basename(legacyClaim)],
      'worker must ignore stale legacy residue without leaving new residue',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a real reclaiming holder killed by SIGKILL is reclaimed by the next process with no residue', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  try {
    writeFileSync(file, lockPayloadFor(deadPid(), 'stalekey123456'), { mode: 0o600 });
    const holder = startWorker(['hold', runtimeRoot]);
    await waitFor(() => holder.out().includes('__ACQUIRED__'));
    assert.equal(
      JSON.parse(readFileSync(file, 'utf8')).pid,
      holder.child.pid,
      'holder must have reclaimed the dead lock',
    );
    holder.child.kill('SIGKILL');
    const killed = await holder.result;
    assert.equal(killed.signal, 'SIGKILL');
    assert.equal(existsSync(file), true, 'SIGKILL leaves the dead holder lock for stale reclaim');

    const tried = await runWorker(['try', runtimeRoot]);
    assert.equal(tried.code, 0, tried.err);
    const result = parseLine<{ acquired: boolean; releaseResult?: string }>(tried.out, '__RESULT__');
    assert.equal(result?.acquired, true, 'next process must reclaim the SIGKILLed holder lock');
    assert.equal(result?.releaseResult, 'released');
    assert.deepEqual(readdirSync(locksDir), [], 'no residue after recovering from SIGKILL');
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('two real processes racing to reclaim a dead lock with legacy claim residue: one wins and residue is ignored', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  const locksDir = path.join(runtimeRoot, '.locks');
  const legacyClaim = path.join(locksDir, `.${RUNTIME_GC_LOCK_FILE}.reclaim.stale-race-claim.lock`);
  try {
    writeFileSync(file, lockPayloadFor(deadPid(), 'stale-race-claim'), { mode: 0o600 });
    writeFileSync(legacyClaim, lockPayloadFor(deadPid(), 'dead-claim-race'), { mode: 0o600 });
    const results = await raceWorkers(runtimeRoot);
    const winners = results.filter((result) => parseLine<{ acquired: boolean }>(result.out, '__ACQUIRED__'));
    assert.equal(winners.length, 1, `results: ${results.map((result) => result.out).join(' | ')}`);
    for (const result of results) assert.equal(result.code, 0, result.err);
    assert.equal(existsSync(file), false);
    assert.deepEqual(
      readdirSync(locksDir),
      [path.basename(legacyClaim)],
      'only the untouched legacy residue may remain; no new claim or temp is created',
    );
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('held Supervisor gc.lock makes real GC rounds skip lock_busy; ops.lock competition is respected', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'hermit-gc-lock-gc-'));
  const home = base;
  const runtimeRoot = path.join(home, 'runtime');
  mkdirSync(path.join(runtimeRoot, '.locks'), { recursive: true });
  const { log } = makeLogger();
  const lock = new SupervisorGcLock({ runtimeRoot, host, log });
  let opsWorker: ReturnType<typeof startWorker> | null = null;
  try {
    await lock.start();
    assert.equal(lock.held, true);
    for (const dry of [undefined, 'dry']) {
      const result = await runWorker(['gc', home, ...(dry ? [dry] : [])]);
      assert.equal(result.code, 0, result.err);
      const parsed = parseLine<{ skipped: string | null }>(result.out, '__RESULT__');
      assert.equal(parsed?.skipped, 'lock_busy', `dry=${String(dry)}`);
    }
    assert.equal(existsSync(lockFile(runtimeRoot)), true, 'GC round must not touch the live lock');

    await lock.release('test_done');
    assert.equal(existsSync(lockFile(runtimeRoot)), false);

    opsWorker = startWorker(['hold-ops', home]);
    await waitFor(() => opsWorker?.out().includes('__ACQUIRED__') === true);
    const blocked = await runWorker(['gc', home]);
    assert.equal(blocked.code, 0, blocked.err);
    assert.equal(parseLine<{ skipped: string | null }>(blocked.out, '__RESULT__')?.skipped, 'ops_busy');

    // A Supervisor lock and an ops lock are independent; both can be held.
    const second = new SupervisorGcLock({ runtimeRoot, host, log, retryMs: 50 });
    await second.start();
    assert.equal(second.held, true);
    await second.release('test_done');

    opsWorker.child.stdin?.write('release\n');
    const opsResult = await opsWorker.result;
    assert.equal(opsResult.code, 0, opsResult.err);
    opsWorker = null;
    const free = await runWorker(['gc', home]);
    assert.equal(free.code, 0, free.err);
    assert.notEqual(parseLine<{ skipped: string | null }>(free.out, '__RESULT__')?.skipped, 'lock_busy');
    assert.notEqual(parseLine<{ skipped: string | null }>(free.out, '__RESULT__')?.skipped, 'ops_busy');
  } finally {
    if (opsWorker) opsWorker.child.kill('SIGKILL');
    rmSync(base, { recursive: true, force: true });
  }
});
