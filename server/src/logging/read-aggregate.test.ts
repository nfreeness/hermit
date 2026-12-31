import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-log-aggregate-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { parseLogCursor, readLogsWithMeta } = await import('./read.js');
const logsDir = path.join(stateDir, 'logs');
mkdirSync(logsDir, { recursive: true });

function line(ts: string, level: string, msg: string, bindings: Record<string, unknown>): string {
  return `${JSON.stringify({ ts, level, msg, bindings })}\n`;
}

writeFileSync(
  path.join(logsDir, 'server.jsonl'),
  line('2026-01-01T00:00:01.000Z', 'info', 'legacy_line', { bootId: 'old' }),
);
writeFileSync(
  path.join(logsDir, 'api-aaa.jsonl'),
  [
    line('2026-01-01T00:00:02.000Z', 'info', 'api_two', { role: 'api', pid: 100, seq: 2 }),
    line('2026-01-01T00:00:04.000Z', 'warn', 'api_four', { role: 'api', pid: 100, seq: 4 }),
  ].join(''),
);
writeFileSync(
  path.join(logsDir, 'supervisor-bbb.jsonl'),
  [
    line('2026-01-01T00:00:02.000Z', 'info', 'supervisor_two', { role: 'supervisor', pid: 200, seq: 1 }),
    line('2026-01-01T00:00:03.000Z', 'info', 'supervisor_three', { role: 'supervisor', pid: 200, seq: 2 }),
  ].join(''),
);
writeFileSync(
  path.join(logsDir, 'runner-1.jsonl'),
  line('2026-01-01T00:00:02.000Z', 'info', 'runner_two', { role: 'runner', pid: 300, seq: 1, generation: 1 }),
);

test.after(() => rmSync(stateDir, { recursive: true, force: true }));

test('source=server aggregates role files and legacy server.jsonl, newest first by (ts, role, pid, seq)', async () => {
  const result = await readLogsWithMeta({ source: 'server', limit: 10 });
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.entries.map((entry) => entry.msg),
    ['api_four', 'supervisor_three', 'supervisor_two', 'runner_two', 'api_two', 'legacy_line'],
  );
  assert.ok(result.entries.every((entry) => entry.source === 'server'));
});

test('role and generation filters match the effective role and binding', async () => {
  const api = await readLogsWithMeta({ source: 'server', role: 'api' });
  assert.deepEqual(
    api.entries.map((entry) => entry.msg),
    ['api_four', 'api_two', 'legacy_line'],
  );
  const supervisor = await readLogsWithMeta({ source: 'server', role: 'supervisor' });
  assert.deepEqual(
    supervisor.entries.map((entry) => entry.msg),
    ['supervisor_three', 'supervisor_two'],
  );
  const runner = await readLogsWithMeta({ source: 'server', role: 'runner', generation: '1' });
  assert.deepEqual(
    runner.entries.map((entry) => entry.msg),
    ['runner_two'],
  );
  assert.deepEqual((await readLogsWithMeta({ source: 'server', generation: '2' })).entries, []);
});

test('cursor paging returns each row once and older rows only', async () => {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const result = await readLogsWithMeta({
      source: 'server',
      limit: 2,
      ...(cursor ? { cursor: parseLogCursor(cursor) ?? undefined } : {}),
    });
    seen.push(...result.entries.map((entry) => entry.msg));
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
    assert.ok(parseLogCursor(cursor));
  }
  assert.deepEqual(seen, ['api_four', 'supervisor_three', 'supervisor_two', 'runner_two', 'api_two', 'legacy_line']);
  assert.equal(new Set(seen).size, seen.length);
});

test('an invalid cursor is rejected by the parser', () => {
  assert.equal(parseLogCursor('not-base64'), null);
  assert.equal(parseLogCursor(Buffer.from('{"ts":"bad"}').toString('base64url')), null);
  assert.equal(parseLogCursor(Buffer.from('[]').toString('base64url')), null);
});

test('more files than the aggregate cap marks the result truncated', async () => {
  for (let index = 0; index < 70; index += 1) {
    writeFileSync(
      path.join(logsDir, `api-extra-${String(index).padStart(3, '0')}.jsonl`),
      line('2026-01-01T00:00:05.000Z', 'info', `extra_${index}`, { role: 'api', pid: 400, seq: index + 1 }),
    );
  }
  const result = await readLogsWithMeta({ source: 'server', limit: 5 });
  assert.equal(result.truncated, true);
  assert.equal(result.entries.length, 5);
});
