import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from './logger.js';
import { MAX_LOG_LIMIT, normalizeLogLimit, readLogs } from './read.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-log-read-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('the newest matching lines come back first', () => {
  const file = path.join(root, 'limit.jsonl');
  const log = new Logger({ file });
  for (let index = 0; index < 5; index += 1) log.info(`line-${index}`);

  const entries = readLogs({ file, limit: 2 });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['line-4', 'line-3'],
  );
});

test('runId filters on the binding the run wrote', () => {
  const file = path.join(root, 'run.jsonl');
  const log = new Logger({ file });
  log.child({ runId: 'run-a' }).info('a-1');
  log.child({ runId: 'run-b' }).info('b-1');
  log.child({ runId: 'run-a' }).warn('a-2');

  const entries = readLogs({ file, runId: 'run-a' });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['a-2', 'a-1'],
  );
  assert.ok(entries.every((entry) => entry.bindings.runId === 'run-a'));
});

test('id filters on connection, client, device, run and session bindings', () => {
  const file = path.join(root, 'id.jsonl');
  const log = new Logger({ file });
  log.child({ connectionId: 'conn-1', clientId: 'tab-1' }).info('ws_connected');
  log.child({ deviceId: 'dev-1' }).info('ws_action');
  log.child({ sessionId: 'session-1', runId: 'run-1' }).warn('ws_rejected');

  assert.deepEqual(
    readLogs({ file, id: 'conn-1' }).map((entry) => entry.msg),
    ['ws_connected'],
  );
  assert.deepEqual(
    readLogs({ file, id: 'tab-1' }).map((entry) => entry.msg),
    ['ws_connected'],
  );
  assert.deepEqual(
    readLogs({ file, id: 'dev-1' }).map((entry) => entry.msg),
    ['ws_action'],
  );
  assert.deepEqual(
    readLogs({ file, id: 'run-1' }).map((entry) => entry.msg),
    ['ws_rejected'],
  );
  assert.deepEqual(
    readLogs({ file, id: 'session-1' }).map((entry) => entry.msg),
    ['ws_rejected'],
  );
  assert.deepEqual(readLogs({ file, id: 'nobody' }), []);
});

test('level is a minimum severity, not an exact match', () => {
  const file = path.join(root, 'level.jsonl');
  const log = new Logger({ file, level: 'debug' });
  log.debug('debug-line');
  log.info('info-line');
  log.warn('warn-line');
  log.error('error-line');

  assert.deepEqual(
    readLogs({ file, level: 'warn' }).map((entry) => entry.msg),
    ['error-line', 'warn-line'],
  );
});

test('rotated generations are read newest first', () => {
  const file = path.join(root, 'rotate.jsonl');
  const log = new Logger({ file, maxBytes: 140, keep: 2 });
  log.info('oldest');
  log.info('middle', { pad: 'x'.repeat(80) });
  log.info('newest', { pad: 'x'.repeat(80) });

  const entries = readLogs({ file, keep: 2 });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['newest', 'middle', 'oldest'],
  );
  // The newest line lives in the active file, the oldest in a generation.
  assert.equal(entries[0]?.msg, 'newest');
});

test('a torn or malformed line is skipped instead of failing the read', () => {
  const file = path.join(root, 'torn.jsonl');
  const log = new Logger({ file });
  log.info('good');
  appendFileSync(file, '{"ts":"2026-01-01T00:00:00.000Z","level":"info"\n');
  appendFileSync(file, 'not json at all\n');

  assert.deepEqual(
    readLogs({ file }).map((entry) => entry.msg),
    ['good'],
  );
});

test('limit defaults to 200 and never exceeds the cap', () => {
  assert.equal(normalizeLogLimit(undefined), 200);
  assert.equal(normalizeLogLimit('50'), 50);
  assert.equal(normalizeLogLimit('0'), 200);
  assert.equal(normalizeLogLimit('abc'), 200);
  assert.equal(normalizeLogLimit(String(MAX_LOG_LIMIT + 1)), MAX_LOG_LIMIT);
});

test('a missing log file answers with an empty list', () => {
  assert.deepEqual(readLogs({ file: path.join(root, 'absent.jsonl') }), []);
});
