import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger, type LogLevel } from './logger.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-logger-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function lines(file: string): Record<string, any>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('a line carries ts, level, msg, bindings and per-event data', async () => {
  const file = path.join(root, 'format.jsonl');
  const log = new Logger({ file, level: 'info' }).child({ runId: 'run-1', sessionId: 's-1' });
  log.info('turn_end', { durationMs: 12, status: 'completed' });
  await log.flush();

  const [line] = lines(file);
  assert.equal(typeof line.ts, 'string');
  assert.equal(line.level, 'info');
  assert.equal(line.msg, 'turn_end');
  assert.deepEqual(line.bindings, { runId: 'run-1', sessionId: 's-1' });
  assert.deepEqual(line.data, { durationMs: 12, status: 'completed' });
  // The standard fields are not duplicated at the top level.
  assert.deepEqual(Object.keys(line).sort(), ['bindings', 'data', 'level', 'msg', 'ts']);
});

test('the level floor drops quieter lines from the file', async () => {
  const file = path.join(root, 'levels.jsonl');
  const log = new Logger({ file, level: 'warn' });
  log.debug('debug-line');
  log.info('info-line');
  log.warn('warn-line');
  log.error('error-line');
  await log.flush();

  assert.deepEqual(
    lines(file).map((line) => line.msg),
    ['warn-line', 'error-line'],
  );
});

test('tokens, authorization headers, attachment signatures and API keys never reach disk', async () => {
  const file = path.join(root, 'redact.jsonl');
  // Built at runtime so the fixture itself contains no credential-shaped text.
  const ownerToken = ['owner', 'secret', 'value'].join('-');
  const bearer = ['Bear', 'er ', 'aaaaaaaaaaaa'].join('');
  const apiKey = ['s', 'k-', 'bbbbbbbbbbbb'].join('');
  const signature = 'cccccccccccc';
  const cookie = 'dddddddddddd';
  const nestedOne = ['e', 'e', 'e', 'e', 'e', 'e', 'e', 'e', 'e', 'e', 'e', 'e'].join('');
  const nestedTwo = ['f', 'f', 'f', 'f', 'f', 'f', 'f', 'f', 'f', 'f', 'f', 'f'].join('');

  const log = new Logger({ file }).child({ runId: 'run-1', ['token']: ownerToken });
  log.info('http_error', {
    ['authorization']: bearer,
    ['cookie']: cookie,
    ['apiKey']: apiKey,
    url: `/api/attachments/abc?sig=${signature}&x=1`,
    note: `key ${apiKey} and ${bearer}`,
    nested: { ['password']: nestedOne, ['access_token']: nestedTwo },
  });
  await log.flush();

  const raw = readFileSync(file, 'utf8');
  for (const secret of [ownerToken, bearer, apiKey, signature, cookie, nestedOne, nestedTwo]) {
    assert.equal(raw.includes(secret), false, `leaked: ${secret}`);
  }
  const [line] = lines(file);
  assert.equal(line.bindings.token, '[redacted]');
  assert.equal(line.data.authorization, '[redacted]');
  assert.equal(line.data.nested.password, '[redacted]');
  assert.match(line.data.url, /sig=\[redacted\]/);
});

test('rotation shifts generations and keeps only the configured number', async () => {
  const file = path.join(root, 'rotate.jsonl');
  const log = new Logger({ file, maxBytes: 200, keep: 2 });
  for (let index = 0; index < 6; index += 1) log.info(`line-${index}`, { pad: 'x'.repeat(60) });
  await log.flush();

  assert.equal(existsSync(file), true);
  assert.equal(existsSync(`${file}.1`), true);
  assert.equal(existsSync(`${file}.2`), true);
  assert.equal(existsSync(`${file}.3`), false);
  // Every line that is still on disk is a complete JSON object.
  for (const target of [file, `${file}.1`, `${file}.2`]) {
    for (const line of lines(target)) assert.equal(typeof line.msg, 'string');
  }
  assert.ok(statSync(file).size <= 200);
});

test('a failed write warns once on stderr and never throws', async () => {
  // The parent of the log file is a regular file, so mkdir fails.
  const blocker = path.join(root, 'blocker');
  writeFileSync(blocker, '');
  const file = path.join(blocker, 'server.jsonl');
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const log = new Logger({ file });
    assert.doesNotThrow(() => log.info('first'));
    assert.doesNotThrow(() => log.info('second'));
    await log.flush();
  } finally {
    process.stderr.write = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /日志写入失败/);
});

test('an unserializable value still produces a line', async () => {
  const file = path.join(root, 'circular.jsonl');
  const log = new Logger({ file });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  log.info('circular', { circular });
  await log.flush();
  const [line] = lines(file);
  assert.equal(line.msg, 'circular');
  assert.equal(line.data.circular.self, '[circular]');
});

test('scope stamps module and child can override the scope', async () => {
  const file = path.join(root, 'scope.jsonl');
  const log = new Logger({ file, scope: 'run' }, { runId: 'r1' });
  log.info('parent');
  log.child({ turnId: 't1' }).info('child-inherited');
  log.child({}, 'ws').info('child-overridden');
  await log.flush();
  const entries = lines(file);
  assert.deepEqual(entries[0].bindings, { runId: 'r1', module: 'run' });
  assert.deepEqual(entries[1].bindings, { runId: 'r1', module: 'run', turnId: 't1' });
  assert.deepEqual(entries[2].bindings, { runId: 'r1', module: 'ws' });
});

test('levelFor resolves per module on every write and children inherit it', async () => {
  const file = path.join(root, 'dynamic.jsonl');
  const levels: Record<string, LogLevel> = { run: 'info', ws: 'debug' };
  const log = new Logger({ file, levelFor: (scope) => levels[scope] ?? 'info' });
  const runLog = log.child({ runId: 'r1' }, 'run');
  const wsLog = log.child({ connectionId: 'c1' }, 'ws');
  runLog.debug('run-debug-dropped');
  wsLog.debug('ws-debug-kept');
  levels.run = 'debug';
  levels.ws = 'error';
  runLog.debug('run-debug-now-kept');
  wsLog.debug('ws-debug-now-dropped');
  await log.flush();
  const entries = lines(file);
  assert.deepEqual(
    entries.map((line) => line.msg),
    ['ws-debug-kept', 'run-debug-now-kept'],
  );
  assert.deepEqual(entries[0].bindings, { connectionId: 'c1', module: 'ws' });
  assert.deepEqual(entries[1].bindings, { runId: 'r1', module: 'run' });
});

test('console mirror follows the dynamic level', async () => {
  const file = path.join(root, 'mirror.jsonl');
  const mirrored: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (chunk: unknown) => {
    mirrored.push(String(chunk));
  };
  console.warn = (chunk: unknown) => {
    mirrored.push(String(chunk));
  };
  try {
    let floor: LogLevel = 'info';
    const log = new Logger({ file, console: true, levelFor: () => floor });
    log.debug('dropped');
    log.info('kept-info');
    floor = 'warn';
    log.info('dropped-info');
    log.warn('kept-warn');
    await log.flush();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  assert.deepEqual(
    lines(file).map((line) => line.msg),
    ['kept-info', 'kept-warn'],
  );
  assert.equal(mirrored.length, 2);
  assert.match(mirrored[0] ?? '', /kept-info/);
  assert.match(mirrored[1] ?? '', /kept-warn/);
});

test('logAlways bypasses the threshold, still redacts and mirrors', async () => {
  const file = path.join(root, 'always.jsonl');
  const mirrored: string[] = [];
  const originalLog = console.log;
  console.log = (chunk: unknown) => {
    mirrored.push(String(chunk));
  };
  try {
    const log = new Logger({ file, level: 'error', console: true, levelFor: () => 'error' });
    log.info('filtered');
    log.logAlways('info', 'log_level_changed', { reason: 'reset', token: 'secret-token-value' });
    await log.flush();
  } finally {
    console.log = originalLog;
  }
  const entries = lines(file);
  assert.deepEqual(
    entries.map((line) => line.msg),
    ['log_level_changed'],
  );
  assert.equal(readFileSync(file, 'utf8').includes('secret-token-value'), false);
  assert.equal(entries[0].data.token, '[redacted]');
  assert.equal(mirrored.length, 1);
  assert.match(mirrored[0] ?? '', /log_level_changed/);
});

test('rotated generations older than maxAgeDays are removed on the first write', async () => {
  const file = path.join(root, 'age.jsonl');
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  const recent = new Date(Date.now() - 13 * 24 * 60 * 60 * 1000);
  writeFileSync(`${file}.1`, '{"old":1}\n');
  writeFileSync(`${file}.2`, '{"fresh":1}\n');
  utimesSync(`${file}.1`, old, old);
  utimesSync(`${file}.2`, recent, recent);
  const log = new Logger({ file, keep: 3, maxAgeDays: 14 });
  log.info('hello');
  await log.flush();
  assert.equal(existsSync(`${file}.1`), false);
  assert.equal(existsSync(`${file}.2`), true);
});

test('rotation also prunes expired generations', async () => {
  const file = path.join(root, 'rotate-age.jsonl');
  writeFileSync(file, `{"seed":"${'x'.repeat(80)}"}\n`);
  writeFileSync(`${file}.1`, '{"generation":1}\n');
  const log = new Logger({ file, maxBytes: 300, keep: 3, maxAgeDays: 14 });
  log.info('first', { pad: 'a'.repeat(30) });
  await log.flush();
  assert.equal(existsSync(`${file}.1`), true);
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
  utimesSync(`${file}.1`, old, old);
  log.info('second', { pad: 'b'.repeat(30) });
  await log.flush();
  assert.equal(existsSync(`${file}.2`), false);
  assert.equal(existsSync(`${file}.1`), true);
  assert.equal(existsSync(file), true);
});

test('a shared sequence stamps monotonic seq bindings on root and child lines', async () => {
  const file = path.join(root, 'seq.jsonl');
  const sequence = { value: 0 };
  const log = new Logger({ file, sequence }, { role: 'api', pid: 42 });
  log.info('one');
  log.child({ sessionId: 's-1' }).warn('two');
  log.info('three');
  await log.flush();

  const entries = lines(file);
  assert.deepEqual(
    entries.map((line) => line.bindings.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    entries.map((line) => line.bindings.role),
    ['api', 'api', 'api'],
  );
  assert.equal(entries[1]?.bindings.sessionId, 's-1');
});
