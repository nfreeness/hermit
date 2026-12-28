import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-client-log-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'diagnostics-owner-token';
delete process.env.HERMIT_LOG_LEVEL;

const tokens = {
  a: 'diagnostics-paired-device-token',
  b: '{{SECRET_1h5q3m8z}}',
  c: '{{SECRET_9k2x7p4w}}',
  malformed: '{{SECRET_4n8v2c6t}}',
};
const devices = [
  ['dev_111111', tokens.a],
  ['dev_222222', tokens.b],
  ['dev_333333', tokens.c],
  ['dev_444444', tokens.malformed],
] as const;

writeFileSync(
  path.join(stateDir, 'devices.json'),
  JSON.stringify({
    version: 1,
    devices: devices.map(([id, token]) => ({
      id,
      label: id,
      hash: createHash('sha256').update(token).digest('hex'),
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: null,
      address: null,
      platform: null,
      browser: null,
      userAgent: null,
      autoLabel: null,
      renamed: false,
      local: false,
    })),
  }),
  { mode: 0o600 },
);

const { apiRouter } = await import('./api.js');
const { attachIdentity, checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { Logger } = await import('../logging/logger.js');
const { defaultClientLogFile } = await import('../logging/client-log.js');

const clientLogFile = path.join(stateDir, 'client.jsonl');
const auditFile = path.join(stateDir, 'audit.jsonl');
const auditLogger = new Logger({ file: auditFile, scope: 'http' });

const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts: new PromptStore(stateDir),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
  clientLogFile,
  clientLogAudit: auditLogger,
} as unknown as Parameters<typeof apiRouter>[0];

const app = express();
app.use('/api', async (req, res, next) => {
  const access = await checkHttpAccess(req);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error ?? 'unauthorized' });
    return;
  }
  attachIdentity(req, access.identity);
  next();
});
app.use('/api', apiRouter(deps));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

test.after(() => {
  server.close();
  rmSync(stateDir, { recursive: true, force: true });
});

const client = { clientId: 'tab-1', app: 'desktop', appVersion: '0.2.0' };

async function post(
  body: unknown,
  token: string | null = tokens.a,
): Promise<{ status: number; body: { accepted?: number; dropped?: number; code?: string } }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}/diagnostics/client-log`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as { accepted?: number; dropped?: number; code?: string },
  };
}

async function setLogLevel(body: unknown): Promise<void> {
  const response = await fetch(`${base}/diagnostics/log-level`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.HERMIT_TOKEN}`,
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
}

function clientLines(): Array<{
  ts: string;
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
}> {
  try {
    return readFileSync(clientLogFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function auditLines(): Array<{
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
}> {
  try {
    return readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('client-log requires the token gate', async () => {
  const response = await post({ client, events: [] }, null);
  assert.equal(response.status, 401);
});

test('malformed envelopes are 400 request_malformed and audited once per device', async () => {
  const invalid: unknown[] = [
    [],
    {},
    { events: [] },
    { client: { clientId: 'bad id' }, events: [] },
    { client: { app: 'web' }, events: [] },
    { client, events: 'not-array' },
    { client, events: Array.from({ length: 33 }, () => ({ msg: 'ws_open', data: { channel: 'chat' } })) },
    // More than 64 KiB, still under the HTTP parser's limit.
    {
      client,
      events: Array.from({ length: 20 }, () => ({ msg: 'console_error', data: { label: 'x'.repeat(4000) } })),
    },
  ];
  for (const body of invalid) {
    const response = await post(body, tokens.malformed);
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 120));
    assert.equal(response.body.code, 'request_malformed');
  }
  // One audit line per device per minute.
  const audits = auditLines().filter((line) => line.bindings.deviceId === 'dev_444444');
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.msg, 'client_log_rejected');
  assert.equal(audits[0]?.level, 'warn');
  assert.equal(audits[0]?.data?.reason, 'malformed');
  assert.equal(clientLines().length, 0);
});

test('accepted events land in client.jsonl with server bindings and redaction', async () => {
  const response = await post(
    {
      client,
      events: [
        {
          msg: 'console_error',
          level: 'warn',
          ts: '2026-12-20T01:02:03.000Z',
          connectionId: 'conn-9',
          sessionId: 'sess-9',
          data: {
            label: '[object]',
            message: 'request failed Bearer abcdefghijklmnop',
            stack: 'Error: boom\n    at a.ts:1:1\n    at b.ts:2:2',
          },
        },
        { msg: 'ws_open', data: { openedOnce: false, attempt: 0, channel: 'chat' } },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 2, dropped: 0 });

  const lines = clientLines();
  assert.equal(lines.length, 2);
  const consoleLine = lines[0]!;
  assert.equal(consoleLine.level, 'warn');
  assert.equal(consoleLine.msg, 'console_error');
  assert.equal(consoleLine.bindings.module, 'client');
  assert.equal(consoleLine.bindings.deviceId, 'dev_111111');
  assert.equal(consoleLine.bindings.clientId, 'tab-1');
  assert.equal(consoleLine.bindings.app, 'desktop');
  assert.equal(consoleLine.bindings.appVersion, '0.2.0');
  assert.equal(consoleLine.bindings.connectionId, 'conn-9');
  assert.equal(consoleLine.bindings.sessionId, 'sess-9');
  assert.match(String(consoleLine.bindings.bootId), /^[0-9a-f]{12}$/);
  assert.equal(consoleLine.data?.clientTs, '2026-12-20T01:02:03.000Z');
  assert.equal(consoleLine.data?.message, 'request failed Bearer [redacted]');
  assert.ok(!readFileSync(clientLogFile, 'utf8').includes('abcdefghijklmnop'));

  const wsLine = lines[1]!;
  assert.equal(wsLine.level, 'info');
  assert.equal(wsLine.msg, 'ws_open');
  assert.equal(wsLine.data?.openedOnce, false);
  assert.equal(wsLine.data?.channel, 'chat');
  // The client log must not leak into server.jsonl.
  const serverLogPath = path.join(stateDir, 'logs', 'server.jsonl');
  const serverLog = existsSync(serverLogPath) ? readFileSync(serverLogPath, 'utf8') : '';
  assert.ok(!serverLog.includes('console_error'));
  assert.ok(!serverLog.includes('tab-1'));
});

test('invalid individual events are dropped without failing the batch', async () => {
  const response = await post(
    {
      client,
      events: [
        { msg: 'not_in_table' },
        { msg: 'console_error', level: 'error' },
        { msg: 'console_error', data: { label: 'ok', token: 'secret' } },
        { msg: 'console_error', data: { label: { nested: 'object' } } },
        { msg: 'console_error', data: { label: ['array'] } },
        { msg: 'console_error', data: { label: 'x'.repeat(1001) } },
        { msg: 'console_error', data: { stack: 's'.repeat(2001) } },
        {
          msg: 'console_error',
          data: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, 'v'])),
        },
        {
          msg: 'console_error',
          data: {
            label: 'l'.repeat(1000),
            message: 'm'.repeat(1000),
            stack: 's'.repeat(2000),
            source: 'u'.repeat(1000),
          },
        },
        {
          msg: 'ws_closed',
          data: {
            code: 1006,
            wasClean: false,
            opened: true,
            retryAttempt: 1,
            reason: '',
            suppressed: 2,
            channel: 'terminal',
          },
        },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 1, dropped: 9 });
  const lines = clientLines();
  assert.equal(lines.at(-1)?.msg, 'ws_closed');
  assert.equal(lines.at(-1)?.bindings.deviceId, 'dev_111111');
});

test('events below the client module level are dropped without spending rate limit', async () => {
  await setLogLevel({ mode: 'base' });
  for (let index = 0; index < 70; index += 1) {
    const response = await post(
      { client: { clientId: 'tab-b', app: 'web' }, events: [{ msg: 'console_warn', data: { label: 'noise' } }] },
      tokens.b,
    );
    assert.equal(response.status, 202);
    assert.deepEqual(response.body, { accepted: 0, dropped: 1 });
  }
  const stillAllowed = await post(
    { client: { clientId: 'tab-b', app: 'web' }, events: [{ msg: 'console_error', data: { label: 'kept' } }] },
    tokens.b,
  );
  assert.deepEqual(stillAllowed.body, { accepted: 1, dropped: 0 });
  assert.equal(clientLines().filter((line) => line.bindings.deviceId === 'dev_222222').length, 1);

  await setLogLevel({ mode: 'diagnostic', ttlSeconds: 30, modules: { client: 'debug' } });
  try {
    const debug = await post(
      { client: { clientId: 'tab-b', app: 'web' }, events: [{ msg: 'console_warn', data: { label: 'debug-now' } }] },
      tokens.b,
    );
    assert.deepEqual(debug.body, { accepted: 1, dropped: 0 });
    const lines = clientLines().filter((line) => line.bindings.deviceId === 'dev_222222');
    assert.equal(lines.length, 2);
    assert.equal(lines[1]?.msg, 'console_warn');
    assert.equal(lines[1]?.level, 'debug');
  } finally {
    await setLogLevel({ mode: 'base' });
  }
});

test('session open and older prefetch events validate at their fixed levels', async () => {
  const response = await post(
    {
      client: { clientId: 'tab-open', app: 'web' },
      events: [
        { msg: 'session_open_failed', data: { code: 'http_500', source: 'http' } },
        { msg: 'session_open_offline', data: { source: 'http' } },
        { msg: 'older_prefetch_stopped', data: { reason: 'budget', attempt: 6 } },
        { msg: 'session_open_failed', level: 'error', data: { code: 'http_500' } },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 3, dropped: 1 });
  const openLines = clientLines()
    .filter((line) => line.bindings.clientId === 'tab-open')
    .slice(-3);
  assert.deepEqual(
    openLines.map((line) => [line.msg, line.level]),
    [
      ['session_open_failed', 'warn'],
      ['session_open_offline', 'warn'],
      ['older_prefetch_stopped', 'info'],
    ],
  );
  assert.equal(openLines[0]?.data?.code, 'http_500');
  assert.equal(openLines[2]?.data?.reason, 'budget');
});

test('per-device token bucket caps at 60 events per minute and audits once', async () => {
  const events = (count: number) =>
    Array.from({ length: count }, () => ({ msg: 'ws_ticket_failed', data: { kind: 'network' } }));
  const first = await post({ client: { clientId: 'tab-c', app: 'web' }, events: events(32) }, tokens.c);
  assert.deepEqual(first.body, { accepted: 32, dropped: 0 });
  const second = await post({ client: { clientId: 'tab-c', app: 'web' }, events: events(28) }, tokens.c);
  assert.deepEqual(second.body, { accepted: 28, dropped: 0 });
  const over = await post({ client: { clientId: 'tab-c', app: 'web' }, events: events(5) }, tokens.c);
  assert.deepEqual(over.body, { accepted: 0, dropped: 5 });
  const overAgain = await post({ client: { clientId: 'tab-c', app: 'web' }, events: events(3) }, tokens.c);
  assert.deepEqual(overAgain.body, { accepted: 0, dropped: 3 });

  assert.equal(clientLines().filter((line) => line.bindings.deviceId === 'dev_333333').length, 60);
  const audits = auditLines().filter(
    (line) => line.bindings.deviceId === 'dev_333333' && line.data?.reason === 'rate_limited',
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0]?.msg, 'client_log_rejected');
  assert.equal(audits[0]?.bindings.clientId, 'tab-c');
  assert.equal(audits[0]?.data?.dropped, 5);

  // Another device has its own bucket.
  const other = await post(
    { client: { clientId: 'tab-a2', app: 'web' }, events: [{ msg: 'ws_resync_rejected', data: { code: 'stale' } }] },
    tokens.a,
  );
  assert.deepEqual(other.body, { accepted: 1, dropped: 0 });
});

test('delivery_disconnected accepts identifiers and counts, drops unknown keys, and never stores prompt text', async () => {
  const bodyText = '断线恢复正文不要落盘';
  const response = await post(
    {
      client: { clientId: 'tab-delivery', app: 'web' },
      events: [
        {
          msg: 'delivery_disconnected',
          ts: '2026-12-20T03:04:05.000Z',
          data: { runIds: 'run-1,run-2', draft: 1, restoredToComposer: 1 },
        },
        {
          msg: 'delivery_disconnected',
          data: { runIds: 'run-3', draft: 0, restoredToComposer: 0, text: bodyText },
        },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 1, dropped: 1 });

  const line = clientLines().find((entry) => entry.bindings.clientId === 'tab-delivery');
  assert.ok(line);
  assert.equal(line.level, 'info');
  assert.equal(line.msg, 'delivery_disconnected');
  assert.deepEqual(line.data, {
    clientTs: '2026-12-20T03:04:05.000Z',
    runIds: 'run-1,run-2',
    draft: 1,
    restoredToComposer: 1,
  });
  assert.ok(!readFileSync(clientLogFile, 'utf8').includes(bodyText));
});

test('draft lifecycle events accept source/reason/code, drop prompt text, and stay at info', async () => {
  const bodyText = '乐观会话正文不要落盘';
  const response = await post(
    {
      client: { clientId: 'tab-draft', app: 'web' },
      events: [
        { msg: 'draft_promoted', data: { source: 'session_started' } },
        { msg: 'draft_rollback', data: { reason: 'turn_end_error', code: 'run_timeout' } },
        { msg: 'draft_rollback', data: { reason: 'rejected', text: bodyText } },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 2, dropped: 1 });

  const lines = clientLines().filter((entry) => entry.bindings.clientId === 'tab-draft');
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.level, 'info');
  assert.equal(lines[0]?.msg, 'draft_promoted');
  assert.deepEqual(lines[0]?.data, { source: 'session_started' });
  assert.equal(lines[1]?.level, 'info');
  assert.equal(lines[1]?.msg, 'draft_rollback');
  assert.deepEqual(lines[1]?.data, { reason: 'turn_end_error', code: 'run_timeout' });
  assert.ok(!readFileSync(clientLogFile, 'utf8').includes(bodyText));
});

test('draft reconciliation events use fixed levels, accept result, and drop content or unknown keys', async () => {
  const bodyText = '对账日志不要包含正文';
  const response = await post(
    {
      client: { clientId: 'tab-reconcile', app: 'web' },
      events: [
        {
          msg: 'draft_unconfirmed',
          data: { reason: 'detail_failed', code: 'http_409', source: 'hello' },
        },
        {
          msg: 'draft_recheck',
          data: { result: 'unconfirmed', reason: 'partial_timeout', code: 'timeout' },
        },
        { msg: 'draft_rollback', data: { reason: 'user_restore' } },
        { msg: 'draft_abandoned', data: { source: 'candidate' } },
        { msg: 'draft_unconfirmed', data: { reason: 'list_failed', text: bodyText, name: 'draft.png' } },
        { msg: 'draft_unconfirmed', level: 'error', data: { reason: 'list_failed' } },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 4, dropped: 2 });

  const lines = clientLines().filter((entry) => entry.bindings.clientId === 'tab-reconcile');
  assert.deepEqual(
    lines.map((entry) => ({ msg: entry.msg, level: entry.level })),
    [
      { msg: 'draft_unconfirmed', level: 'warn' },
      { msg: 'draft_recheck', level: 'info' },
      { msg: 'draft_rollback', level: 'info' },
      { msg: 'draft_abandoned', level: 'info' },
    ],
  );
  assert.deepEqual(lines[0]?.data, { reason: 'detail_failed', code: 'http_409', source: 'hello' });
  assert.deepEqual(lines[1]?.data, { result: 'unconfirmed', reason: 'partial_timeout', code: 'timeout' });
  assert.deepEqual(lines[2]?.data, { reason: 'user_restore' });
  assert.deepEqual(lines[3]?.data, { source: 'candidate' });
  const raw = readFileSync(clientLogFile, 'utf8');
  assert.equal(raw.includes(bodyText), false);
  assert.equal(raw.includes('draft.png'), false);
});

test('server base and capability diagnostics stay at warn and keep only protocol fields', async () => {
  const secret = 'server base diagnostics body';
  const response = await post(
    {
      client: { clientId: 'tab-meta', app: 'desktop' },
      events: [
        { msg: 'server_base_invalid', data: { source: 'desktop', reason: 'invalid_origin' } },
        { msg: 'server_base_invalid', data: { source: 'desktop', reason: 'invalid_origin', url: secret } },
        { msg: 'server_meta_invalid', data: { reason: 'invalid_capabilities' } },
        { msg: 'server_capability_missing', data: { capability: 'frame_chunks' } },
        { msg: 'server_capability_missing', level: 'error', data: { capability: 'frame_chunks' } },
      ],
    },
    tokens.a,
  );
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { accepted: 3, dropped: 2 });

  const lines = clientLines().filter((entry) => entry.bindings.clientId === 'tab-meta');
  assert.deepEqual(
    lines.map((entry) => ({ msg: entry.msg, level: entry.level, data: entry.data })),
    [
      { msg: 'server_base_invalid', level: 'warn', data: { source: 'desktop', reason: 'invalid_origin' } },
      { msg: 'server_meta_invalid', level: 'warn', data: { reason: 'invalid_capabilities' } },
      { msg: 'server_capability_missing', level: 'warn', data: { capability: 'frame_chunks' } },
    ],
  );
  assert.equal(readFileSync(clientLogFile, 'utf8').includes(secret), false);
});

test('tests never write to the real state directory by default', () => {
  assert.equal(defaultClientLogFile(), null);
});
