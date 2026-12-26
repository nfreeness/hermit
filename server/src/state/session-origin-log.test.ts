import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from '../logging/logger.js';
import {
  clearSessionOriginWithLog,
  recordSessionOriginWithLog,
  sessionOriginErrorCode,
  type SessionOriginLogInput,
} from './session-origin-log.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-session-origin-log-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function capture(name: string) {
  const file = path.join(root, `${name}.jsonl`);
  const log = new Logger({ file, level: 'info', scope: 'state', console: false });
  return {
    log,
    file,
    async lines(): Promise<Record<string, any>[]> {
      await log.flush();
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, any>);
    },
  };
}

const origin = {
  backend: 'claude-code' as const,
  projectPath: '/private/project',
  titleSeed: '私密标题不要落盘',
  startedAt: '2026-01-01T00:00:00.000Z',
  runId: 'run-42',
};

test('recordSessionOriginWithLog emits recorded info with sessionId binding and runId only', async () => {
  const captureLog = capture('recorded');
  let recordedWith: { sessionId: string; origin: SessionOriginLogInput } | null = null;
  let notified = 0;
  await recordSessionOriginWithLog({
    log: captureLog.log,
    sessionId: 'sess-1',
    origin,
    record: async (sessionId, input) => {
      recordedWith = { sessionId, origin: input };
      return {} as never;
    },
    onRecorded: () => {
      notified += 1;
    },
  });
  assert.deepEqual(recordedWith, { sessionId: 'sess-1', origin });
  assert.equal(notified, 1);
  const lines = await captureLog.lines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.level, 'info');
  assert.equal(lines[0]?.msg, 'session_origin_recorded');
  assert.deepEqual(lines[0]?.bindings, { module: 'state', sessionId: 'sess-1' });
  assert.deepEqual(lines[0]?.data, { runId: 'run-42' });
  const raw = readFileSync(captureLog.file, 'utf8');
  for (const hidden of ['/private/project', '私密标题不要落盘']) {
    assert.equal(raw.includes(hidden), false);
  }
});

test('recordSessionOriginWithLog warns with a stable code and never logs the error message', async () => {
  const captureLog = capture('failed');
  let notified = 0;
  await recordSessionOriginWithLog({
    log: captureLog.log,
    sessionId: 'sess-2',
    origin,
    record: async () => {
      throw Object.assign(new Error('disk says secret /private/project'), { code: 'EACCES' });
    },
    onRecorded: () => {
      notified += 1;
    },
  });
  assert.equal(notified, 0);
  const lines = await captureLog.lines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.level, 'warn');
  assert.equal(lines[0]?.msg, 'session_origin_record_failed');
  assert.deepEqual(lines[0]?.bindings, { module: 'state', sessionId: 'sess-2' });
  assert.deepEqual(lines[0]?.data, { runId: 'run-42', code: 'EACCES' });
  const raw = readFileSync(captureLog.file, 'utf8');
  assert.equal(raw.includes('secret'), false);
  assert.equal(raw.includes('/private/project'), false);
  assert.equal(raw.includes('私密标题不要落盘'), false);

  const generic = capture('failed-generic');
  await recordSessionOriginWithLog({
    log: generic.log,
    sessionId: 'sess-3',
    origin,
    record: async () => {
      throw new Error('no code on this error');
    },
  });
  const genericLines = await generic.lines();
  assert.deepEqual(genericLines[0]?.data, { runId: 'run-42', code: 'state_write_failed' });
  assert.equal(readFileSync(generic.file, 'utf8').includes('no code on this error'), false);
});

test('clearSessionOriginWithLog emits cleared only on success and warns with code on failure', async () => {
  const clearedLog = capture('cleared');
  let notified = 0;
  await clearSessionOriginWithLog({
    log: clearedLog.log,
    sessionId: 'sess-4',
    clear: async () => true,
    onCleared: () => {
      notified += 1;
    },
  });
  assert.equal(notified, 1);
  const clearedLines = await clearedLog.lines();
  assert.equal(clearedLines.length, 1);
  assert.equal(clearedLines[0]?.level, 'info');
  assert.equal(clearedLines[0]?.msg, 'session_origin_cleared');
  assert.deepEqual(clearedLines[0]?.bindings, { module: 'state', sessionId: 'sess-4' });
  assert.equal(clearedLines[0]?.data, undefined);

  const noopLog = capture('noop');
  await clearSessionOriginWithLog({
    log: noopLog.log,
    sessionId: 'sess-5',
    clear: async () => false,
  });
  assert.deepEqual(await noopLog.lines(), []);

  const failedLog = capture('clear-failed');
  await clearSessionOriginWithLog({
    log: failedLog.log,
    sessionId: 'sess-6',
    clear: async () => {
      throw Object.assign(new Error('lock timeout secret'), { code: 'ELOCK' });
    },
  });
  const failedLines = await failedLog.lines();
  assert.equal(failedLines.length, 1);
  assert.equal(failedLines[0]?.level, 'warn');
  assert.equal(failedLines[0]?.msg, 'session_origin_clear_failed');
  assert.deepEqual(failedLines[0]?.bindings, { module: 'state', sessionId: 'sess-6' });
  assert.deepEqual(failedLines[0]?.data, { code: 'ELOCK' });
  assert.equal(readFileSync(failedLog.file, 'utf8').includes('secret'), false);
});

test('sessionOriginErrorCode only accepts a non-empty string error.code and falls back stable', () => {
  assert.equal(sessionOriginErrorCode({ code: 'EEXIST' }), 'EEXIST');
  assert.equal(sessionOriginErrorCode({ code: 42 }), 'state_write_failed');
  assert.equal(sessionOriginErrorCode({ code: '' }), 'state_write_failed');
  assert.equal(sessionOriginErrorCode(new Error('boom')), 'state_write_failed');
  assert.equal(sessionOriginErrorCode(null), 'state_write_failed');
});
