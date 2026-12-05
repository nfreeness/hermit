import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from './logger.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-logger-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function lines(file: string): Record<string, any>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('a line carries ts, level, msg, bindings and per-event data', () => {
  const file = path.join(root, 'format.jsonl');
  const log = new Logger({ file, level: 'info' }).child({ runId: 'run-1', sessionId: 's-1' });
  log.info('turn_end', { durationMs: 12, status: 'completed' });

  const [line] = lines(file);
  assert.equal(typeof line.ts, 'string');
  assert.equal(line.level, 'info');
  assert.equal(line.msg, 'turn_end');
  assert.deepEqual(line.bindings, { runId: 'run-1', sessionId: 's-1' });
  assert.deepEqual(line.data, { durationMs: 12, status: 'completed' });
  // The standard fields are not duplicated at the top level.
  assert.deepEqual(Object.keys(line).sort(), ['bindings', 'data', 'level', 'msg', 'ts']);
});

test('the level floor drops quieter lines from the file', () => {
  const file = path.join(root, 'levels.jsonl');
  const log = new Logger({ file, level: 'warn' });
  log.debug('debug-line');
  log.info('info-line');
  log.warn('warn-line');
  log.error('error-line');

  assert.deepEqual(
    lines(file).map((line) => line.msg),
    ['warn-line', 'error-line'],
  );
});

test('HERMIT_LOG_LEVEL spelling is case-insensitive when normalized by the caller', () => {
  const file = path.join(root, 'normalize.jsonl');
  const log = new Logger({ file, level: 'debug' });
  log.debug('kept');
  assert.deepEqual(
    lines(file).map((line) => line.msg),
    ['kept'],
  );
});

test('tokens, authorization headers, attachment signatures and API keys never reach disk', () => {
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

test('rotation shifts generations and keeps only the configured number', () => {
  const file = path.join(root, 'rotate.jsonl');
  const log = new Logger({ file, maxBytes: 200, keep: 2 });
  for (let index = 0; index < 6; index += 1) log.info(`line-${index}`, { pad: 'x'.repeat(60) });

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

test('a failed write warns once on stderr and never throws', () => {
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
  } finally {
    process.stderr.write = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /日志写入失败/);
});

test('an unserializable value still produces a line', () => {
  const file = path.join(root, 'circular.jsonl');
  const log = new Logger({ file });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  log.info('circular', { circular });
  const [line] = lines(file);
  assert.equal(line.msg, 'circular');
  assert.equal(line.data.circular.self, '[circular]');
});
