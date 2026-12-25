import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from './logger.js';
import { MAX_LOG_LIMIT, normalizeLogLimit, parseLogLine, readLogs } from './read.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-log-read-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('the newest matching lines come back first', async () => {
  const file = path.join(root, 'limit.jsonl');
  const log = new Logger({ file });
  for (let index = 0; index < 5; index += 1) log.info(`line-${index}`);
  await log.flush();

  const entries = readLogs({ file, limit: 2 });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['line-4', 'line-3'],
  );
});

test('runId filters on the binding the run wrote', async () => {
  const file = path.join(root, 'run.jsonl');
  const log = new Logger({ file });
  log.child({ runId: 'run-a' }).info('a-1');
  log.child({ runId: 'run-b' }).info('b-1');
  log.child({ runId: 'run-a' }).warn('a-2');
  await log.flush();

  const entries = readLogs({ file, runId: 'run-a' });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['a-2', 'a-1'],
  );
  assert.ok(entries.every((entry) => entry.bindings.runId === 'run-a'));
});

test('id filters on connection, client, device, run and session bindings', async () => {
  const file = path.join(root, 'id.jsonl');
  const log = new Logger({ file });
  log.child({ connectionId: 'conn-1', clientId: 'tab-1' }).info('ws_connected');
  log.child({ deviceId: 'dev-1' }).info('ws_action');
  log.child({ sessionId: 'session-1', runId: 'run-1' }).warn('ws_rejected');
  await log.flush();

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

test('level is a minimum severity, not an exact match', async () => {
  const file = path.join(root, 'level.jsonl');
  const log = new Logger({ file, level: 'debug' });
  log.debug('debug-line');
  log.info('info-line');
  log.warn('warn-line');
  log.error('error-line');
  await log.flush();

  assert.deepEqual(
    readLogs({ file, level: 'warn' }).map((entry) => entry.msg),
    ['error-line', 'warn-line'],
  );
});

test('rotated generations are read newest first', async () => {
  const file = path.join(root, 'rotate.jsonl');
  const log = new Logger({ file, maxBytes: 140, keep: 2 });
  log.info('oldest');
  log.info('middle', { pad: 'x'.repeat(80) });
  log.info('newest', { pad: 'x'.repeat(80) });
  await log.flush();

  const entries = readLogs({ file, keep: 2 });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['newest', 'middle', 'oldest'],
  );
  // The newest line lives in the active file, the oldest in a generation.
  assert.equal(entries[0]?.msg, 'newest');
});

test('a torn or malformed line is skipped instead of failing the read', async () => {
  const file = path.join(root, 'torn.jsonl');
  const log = new Logger({ file });
  log.info('good');
  await log.flush();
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

test('parseLogLine accepts complete JSONL entries and rejects anything else', () => {
  const parsed = parseLogLine(
    '{"ts":"2026-01-01T00:00:00.000Z","level":"warn","msg":"ws_rejected","bindings":{"connectionId":"c1"},"data":{"code":"busy"}}',
  );
  assert.deepEqual(parsed, {
    ts: '2026-01-01T00:00:00.000Z',
    level: 'warn',
    msg: 'ws_rejected',
    bindings: { connectionId: 'c1' },
    data: { code: 'busy' },
  });
  assert.equal(parseLogLine(''), null);
  assert.equal(parseLogLine('not json'), null);
  assert.equal(parseLogLine('{"ts":"2026-01-01T00:00:00.000Z","level":"loud","msg":"x","bindings":{}}'), null);
  assert.equal(parseLogLine('[]'), null);
  assert.equal(parseLogLine('{"ts":"2026-01-01T00:00:00.000Z","level":"info"}'), null);
});

test('source selects the file and stamps every entry', () => {
  const serverFile = path.join(root, 'source-server.jsonl');
  const clientFile = path.join(root, 'source-client.jsonl');
  const desktopFile = path.join(root, 'source-desktop.log');
  writeFileSync(
    serverFile,
    `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'server_line', bindings: { module: 'server' } })}\n`,
  );
  writeFileSync(
    clientFile,
    `${JSON.stringify({ ts: '2026-01-01T00:00:01.000Z', level: 'warn', msg: 'console_error', bindings: { module: 'client' } })}\n`,
  );
  writeFileSync(
    desktopFile,
    [
      'legacy plain text line',
      JSON.stringify({
        ts: '2026-01-01T00:00:02.000Z',
        level: 'info',
        msg: 'window_created',
        bindings: { module: 'desktop', windowId: 1 },
      }),
      'torn json {',
      '',
    ].join('\n'),
  );

  assert.deepEqual(
    readLogs({ source: 'client', file: clientFile }).map((entry) => [entry.source, entry.msg]),
    [['client', 'console_error']],
  );
  assert.deepEqual(
    readLogs({ source: 'desktop', file: desktopFile }).map((entry) => [entry.source, entry.msg]),
    [['desktop', 'window_created']],
  );
  // Default source stays server.
  assert.deepEqual(
    readLogs({ file: serverFile }).map((entry) => [entry.source, entry.msg]),
    [['server', 'server_line']],
  );
});

test('identity bindings filter exactly and AND together', async () => {
  const file = path.join(root, 'bindings.jsonl');
  const log = new Logger({ file });
  log.child({ sessionId: 's1', connectionId: 'c1', clientId: 'tab-1', deviceId: 'dev-1', runId: 'r1' }).info('one');
  log.child({ sessionId: 's1', connectionId: 'c2', clientId: 'tab-2', deviceId: 'dev-2', runId: 'r2' }).warn('two');
  log.child({ sessionId: 's2', connectionId: 'c1' }).info('three');
  await log.flush();

  assert.deepEqual(
    readLogs({ file, sessionId: 's1' }).map((entry) => entry.msg),
    ['two', 'one'],
  );
  assert.deepEqual(
    readLogs({ file, connectionId: 'c1' }).map((entry) => entry.msg),
    ['three', 'one'],
  );
  assert.deepEqual(
    readLogs({ file, clientId: 'tab-2' }).map((entry) => entry.msg),
    ['two'],
  );
  assert.deepEqual(
    readLogs({ file, deviceId: 'dev-1' }).map((entry) => entry.msg),
    ['one'],
  );
  assert.deepEqual(
    readLogs({ file, runId: 'r1' }).map((entry) => entry.msg),
    ['one'],
  );
  assert.deepEqual(
    readLogs({ file, sessionId: 's1', connectionId: 'c2', runId: 'r2' }).map((entry) => entry.msg),
    ['two'],
  );
  assert.deepEqual(readLogs({ file, sessionId: 's1', connectionId: 'c1', runId: 'r2' }), []);
});

test('msg matches exactly and since/until are closed ISO bounds', () => {
  const file = path.join(root, 'time.jsonl');
  writeFileSync(
    file,
    [
      { ts: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'alpha', bindings: {} },
      { ts: '2026-01-01T00:00:01.000Z', level: 'info', msg: 'beta', bindings: {} },
      { ts: '2026-01-01T00:00:02.000Z', level: 'warn', msg: 'alpha', bindings: {} },
    ]
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join(''),
  );

  assert.deepEqual(
    readLogs({ file, msg: 'alpha' }).map((entry) => [entry.level, entry.msg]),
    [
      ['warn', 'alpha'],
      ['info', 'alpha'],
    ],
  );
  assert.deepEqual(readLogs({ file, msg: 'alph' }), []);
  assert.deepEqual(
    readLogs({ file, since: '2026-01-01T00:00:01.000Z', until: '2026-01-01T00:00:01.000Z' }).map((entry) => entry.msg),
    ['beta'],
  );
  assert.deepEqual(
    readLogs({ file, since: '2026-01-01T00:00:01.000Z' }).map((entry) => entry.msg),
    ['alpha', 'beta'],
  );
  assert.deepEqual(
    readLogs({ file, until: '2026-01-01T00:00:01.000Z' }).map((entry) => entry.msg),
    ['beta', 'alpha'],
  );
  assert.deepEqual(readLogs({ file, since: '2030-01-01T00:00:00.000Z' }), []);
});
