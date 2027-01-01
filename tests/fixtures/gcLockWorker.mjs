/**
 * Real multi-process worker for `runtime/.locks/gc.lock` concurrency tests.
 *
 * Modes:
 *   race <runtimeRoot> <goFile>      wait for go file, try gc.lock once; the
 *                                    winner holds briefly, releases by nonce
 *                                    and reports both results.
 *   race-gate <runtimeRoot> <goFile> <gateFile>
 *                                    emit __READY__, wait for go, try gc.lock
 *                                    once; a winner emits __ACQUIRED__, samples
 *                                    its lock file while holding, waits for the
 *                                    gate file, then releases by nonce and
 *                                    reports lockLost/releaseResult.
 *   hold <runtimeRoot>               acquire gc.lock and hold until stdin line
 *                                    `release` (or SIGTERM); reports acquisition.
 *   dead <runtimeRoot>               acquire gc.lock and exit without releasing
 *                                    (leaves a stale lock for reclaim tests).
 *   try <runtimeRoot>                single non-blocking acquire; releases own
 *                                    lock by nonce and reports.
 *   gc <home> [dry]                  run one real `runRuntimeGc` round and report
 *                                    skipped/skippedReasons/removed counts.
 */
import { existsSync, readFileSync } from 'node:fs';
import { host } from '../../server/src/process/tree.ts';
import {
  RUNTIME_GC_LOCK_FILE,
  acquireRuntimeLock,
  acquireRuntimeOpsLock,
  releaseRuntimeLock,
  runRuntimeGc,
} from '../../packages/runtime/src/gc.ts';
import { createHostPaths } from '../../packages/runtime/src/paths.ts';

const [mode, target, extra] = process.argv.slice(2);
const emit = (prefix, data) => {
  process.stdout.write(`${prefix}${JSON.stringify(data)}\n`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForGo(goFile) {
  const deadline = Date.now() + 20_000;
  while (!existsSync(goFile) && Date.now() < deadline) {
    await sleep(2);
  }
  if (!existsSync(goFile)) throw new Error('go file never appeared');
}

function hostPathsFor(home) {
  return createHostPaths({ home, stageServerDir: `${home}/stage/server` });
}

function readStartedAt() {
  try {
    const raw = JSON.parse(readFileSync(`${target}/.locks/${RUNTIME_GC_LOCK_FILE}`, 'utf8'));
    return typeof raw.startedAt === 'string' ? raw.startedAt : null;
  } catch {
    return null;
  }
}

if (mode === 'race') {
  const goFile = extra;
  try {
    await waitForGo(goFile);
    const handle = await acquireRuntimeLock(target, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    if (!handle) {
      emit('__RESULT__', { acquired: false, pid: process.pid });
    } else {
      const startedAt = readStartedAt();
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce, startedAt });
      await sleep(150);
      const result = releaseRuntimeLock(handle, host);
      emit('__RESULT__', { acquired: true, pid: process.pid, nonce: handle.nonce, releaseResult: result });
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'race-gate') {
  const goFile = extra;
  const gateFile = process.argv[5];
  emit('__READY__', { pid: process.pid });
  try {
    await waitForGo(goFile);
    const handle = await acquireRuntimeLock(target, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    if (!handle) {
      emit('__RESULT__', { acquired: false, pid: process.pid });
    } else {
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce, startedAt: readStartedAt() });
      let lockLost = false;
      const sample = () => {
        try {
          const raw = JSON.parse(readFileSync(`${target}/.locks/${RUNTIME_GC_LOCK_FILE}`, 'utf8'));
          if (raw.nonce !== handle.nonce) lockLost = true;
        } catch {
          lockLost = true;
        }
      };
      const timer = setInterval(sample, 5);
      const gateDeadline = Date.now() + 20_000;
      while (typeof gateFile === 'string' && !existsSync(gateFile) && Date.now() < gateDeadline) {
        await sleep(2);
      }
      sample();
      clearInterval(timer);
      const result = releaseRuntimeLock(handle, host);
      emit('__RESULT__', {
        acquired: true,
        pid: process.pid,
        nonce: handle.nonce,
        releaseResult: result,
        lockLost,
      });
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'hold') {
  try {
    const handle = await acquireRuntimeLock(target, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    if (!handle) {
      emit('__BUSY__', { pid: process.pid });
      process.exitCode = 3;
    } else {
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce, startedAt: readStartedAt() });
      process.stdin.setEncoding('utf8');
      let buffer = '';
      const release = () => {
        const result = releaseRuntimeLock(handle, host);
        emit('__RESULT__', { pid: process.pid, nonce: handle.nonce, releaseResult: result });
        process.exit(0);
      };
      process.stdin.on('data', (chunk) => {
        buffer += String(chunk);
        if (buffer.includes('release')) release();
      });
      process.on('SIGTERM', release);
      const timer = setTimeout(release, 30_000);
      timer.unref?.();
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'dead') {
  try {
    const handle = await acquireRuntimeLock(target, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    if (!handle) {
      emit('__BUSY__', { pid: process.pid });
      process.exitCode = 3;
    } else {
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce, startedAt: readStartedAt() });
      process.exit(0);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'hold-ops') {
  try {
    const home = target;
    const handle = await acquireRuntimeOpsLock(hostPathsFor(home), host, { waitMs: 0 });
    if (!handle) {
      emit('__BUSY__', { pid: process.pid });
      process.exitCode = 3;
    } else {
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce });
      process.stdin.setEncoding('utf8');
      let buffer = '';
      const release = () => {
        handle.release();
        emit('__RESULT__', { pid: process.pid, releaseResult: 'released' });
        process.exit(0);
      };
      process.stdin.on('data', (chunk) => {
        buffer += String(chunk);
        if (buffer.includes('release')) release();
      });
      process.on('SIGTERM', release);
      const timer = setTimeout(release, 30_000);
      timer.unref?.();
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'try') {
  try {
    const handle = await acquireRuntimeLock(target, RUNTIME_GC_LOCK_FILE, host, { waitMs: 0 });
    if (!handle) {
      emit('__RESULT__', { acquired: false, pid: process.pid });
    } else {
      emit('__ACQUIRED__', { pid: process.pid, nonce: handle.nonce, startedAt: readStartedAt() });
      const result = releaseRuntimeLock(handle, host);
      emit('__RESULT__', { acquired: true, pid: process.pid, nonce: handle.nonce, releaseResult: result });
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'gc') {
  try {
    const home = target;
    const summary = await runRuntimeGc({
      paths: hostPathsFor(home),
      host,
      trigger: 'test',
      dryRun: extra === 'dry',
      log: () => undefined,
    });
    emit('__RESULT__', {
      skipped: summary.skipped,
      skippedReasons: summary.skippedReasons,
      removedBuilds: summary.counts.removedBuilds,
      removedLocks: summary.counts.removedLocks,
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  }
} else {
  process.stderr.write('unknown worker mode\n');
  process.exit(2);
}
