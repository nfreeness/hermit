import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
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
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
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

async function raceWorkers(runtimeRoot: string): Promise<WorkerResult[]> {
  const base = path.dirname(runtimeRoot);
  const goFile = path.join(base, 'go');
  const handles = [startWorker(['race', runtimeRoot, goFile]), startWorker(['race', runtimeRoot, goFile])];
  // Wait until both workers are up (tsx import warm) or a short grace passes.
  const deadline = Date.now() + 250;
  while (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  writeFileSync(goFile, 'go');
  return Promise.all(handles.map((handle) => handle.result));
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
    const winners = results.filter((result) => parseLine<{ acquired: boolean }>(result.out, '__ACQUIRED__'));
    const losers = results.filter((result) => {
      const parsed = parseLine<{ acquired: boolean }>(result.out, '__RESULT__');
      return parsed?.acquired === false;
    });
    assert.equal(winners.length, 1, `results: ${results.map((result) => result.out).join(' | ')}`);
    assert.equal(losers.length, 1);
    for (const result of results) assert.equal(result.code, 0, result.err);
    const winnerResult = parseLine<{ releaseResult: string }>(winners[0]!.out, '__RESULT__');
    assert.equal(winnerResult?.releaseResult, 'released');
    assert.equal(existsSync(lockFile(runtimeRoot)), false);
    assert.deepEqual(readdirSync(path.join(runtimeRoot, '.locks')), []);
  } finally {
    rmSync(path.dirname(runtimeRoot), { recursive: true, force: true });
  }
});

test('two real processes racing to reclaim a dead-pid lock: exactly one wins and no claim leaks', async () => {
  const runtimeRoot = makeRuntimeRoot();
  const file = lockFile(runtimeRoot);
  try {
    writeFileSync(
      file,
      `${JSON.stringify({ pid: deadPid(), startedAt: new Date().toISOString(), nonce: 'stale-race-nonce' })}\n`,
      { mode: 0o600 },
    );
    const results = await raceWorkers(runtimeRoot);
    const winners = results.filter((result) => parseLine<{ acquired: boolean }>(result.out, '__ACQUIRED__'));
    assert.equal(winners.length, 1, `results: ${results.map((result) => result.out).join(' | ')}`);
    for (const result of results) assert.equal(result.code, 0, result.err);
    assert.equal(existsSync(file), false);
    assert.deepEqual(readdirSync(path.join(runtimeRoot, '.locks')), [], 'no stale lock or claim left behind');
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
    await waitFor(() => opsWorker!.out().includes('__ACQUIRED__'));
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
