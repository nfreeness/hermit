import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CrashLoopGuard,
  MEMORY_LOG_COOLDOWN_MS,
  MEMORY_LOG_THRESHOLD_KB,
  loggedUrl,
  memoryLogDue,
  settleWithin,
  shouldReloadAfterCrash,
} from '../../desktop/electron/crashRecovery.ts';

test('two automatic reloads fit in a minute, the third waits for the user', () => {
  const guard = new CrashLoopGuard();
  assert.equal(guard.record(0), true);
  assert.equal(guard.record(10_000), true);
  assert.equal(guard.record(20_000), false);
});

test('crashes older than a minute no longer count', () => {
  const guard = new CrashLoopGuard();
  assert.equal(guard.record(0), true);
  assert.equal(guard.record(1_000), true);
  assert.equal(guard.record(60_001), true);
});

test('a user-requested reload starts a fresh budget', () => {
  const guard = new CrashLoopGuard();
  guard.record(0);
  guard.record(1_000);
  guard.record(2_000);
  guard.reset();
  assert.equal(guard.record(3_000), true);
});

test('only a clean exit is not a crash', () => {
  assert.equal(shouldReloadAfterCrash('crashed'), true);
  assert.equal(shouldReloadAfterCrash('oom'), true);
  assert.equal(shouldReloadAfterCrash('killed'), true);
  assert.equal(shouldReloadAfterCrash('abnormal-exit'), true);
  assert.equal(shouldReloadAfterCrash('clean-exit'), false);
});

test('the crash log keeps the route but never the token', () => {
  const url = new URL('http://127.0.0.1:8787/session/abc');
  url.searchParams.set('token', 'secret');
  url.searchParams.set('x', '1');
  assert.equal(loggedUrl(url.toString()), 'http://127.0.0.1:8787/session/abc?x=1');
  assert.equal(loggedUrl('not a url'), 'not a url');
});

test('a healthy window is never logged', () => {
  assert.equal(memoryLogDue(MEMORY_LOG_THRESHOLD_KB - 1, 1_000_000, null), false);
});

test('the first sample in the trouble zone logs at once', () => {
  assert.equal(memoryLogDue(MEMORY_LOG_THRESHOLD_KB, 1_000_000, null), true);
});

test('a window that stays large logs again only after the cooldown', () => {
  const now = 1_000_000;
  assert.equal(memoryLogDue(MEMORY_LOG_THRESHOLD_KB * 2, now + 1_000, now), false);
  assert.equal(memoryLogDue(MEMORY_LOG_THRESHOLD_KB * 2, now + MEMORY_LOG_COOLDOWN_MS, now), true);
});

test('a heap read that settles in time keeps its value', async () => {
  assert.equal(await settleWithin(Promise.resolve(42), 1_000), 42);
});

test('a rejected heap read is a missing sample, not a failed pass', async () => {
  assert.equal(await settleWithin(Promise.reject(new Error('gone')), 1_000), undefined);
});

test('a hung renderer never holds the sample past the deadline', async () => {
  const never = new Promise<number>(() => {});
  const started = Date.now();
  assert.equal(await settleWithin(never, 20), undefined);
  assert.ok(Date.now() - started >= 15);
});
