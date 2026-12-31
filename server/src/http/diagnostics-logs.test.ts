import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * The endpoint reads the same file the process logger writes, so the sandbox
 * is installed before the module graph resolves `STATE_DIR`. The token gate is
 * mounted here exactly as `index.ts` mounts it: this file is about the route
 * behind that gate, and an unauthenticated read must not answer.
 */
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-logs-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'diagnostics-owner-token';
delete process.env.HERMIT_LOG_LEVEL;
const pairedToken = 'diagnostics-paired-device-token';
writeFileSync(
  path.join(stateDir, 'devices.json'),
  JSON.stringify({
    version: 1,
    devices: [
      {
        id: 'dev_abc123',
        label: '配对设备',
        hash: createHash('sha256').update(pairedToken).digest('hex'),
        createdAt: '2026-01-01T00:00:00.000Z',
        lastSeenAt: null,
        address: null,
        platform: null,
        browser: null,
        userAgent: null,
        autoLabel: null,
        renamed: false,
        local: false,
      },
    ],
  }),
  { mode: 0o600 },
);

const { apiRouter } = await import('./api.js');
const { checkHttpAccess } = await import('./auth.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { CLIENT_LOG_FILE, DESKTOP_LOG_FILE, SERVER_LOG_FILE } = await import('../logging/index.js');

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
} as unknown as Parameters<typeof apiRouter>[0];

const app = express();
app.use('/api', async (req, res, next) => {
  const access = await checkHttpAccess(req);
  if (!access.ok) {
    res.status(access.status).json({ error: access.error ?? 'unauthorized' });
    return;
  }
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

function entry(ts: string, level: string, msg: string, runId: string): string {
  return `${JSON.stringify({ ts, level, msg, bindings: { runId, backend: 'codex' } })}\n`;
}

mkdirSync(path.dirname(SERVER_LOG_FILE), { recursive: true });
appendFileSync(
  SERVER_LOG_FILE,
  [
    `${JSON.stringify({
      ts: '2026-01-01T00:00:00.000Z',
      level: 'info',
      msg: 'ws_connected',
      bindings: { connectionId: 'conn-1', clientId: 'tab-1' },
    })}\n`,
    entry('2026-01-01T00:00:01.000Z', 'info', 'run_created', 'run-a'),
    entry('2026-01-01T00:00:02.000Z', 'warn', 'run_error', 'run-a'),
    entry('2026-01-01T00:00:03.000Z', 'info', 'turn_end', 'run-b'),
    entry('2026-01-01T00:00:04.000Z', 'error', 'http_error', 'run-b'),
  ].join(''),
);
writeFileSync(
  CLIENT_LOG_FILE,
  `${JSON.stringify({
    ts: '2026-01-01T00:00:05.000Z',
    level: 'warn',
    msg: 'console_error',
    bindings: {
      module: 'client',
      bootId: 'boot-1',
      deviceId: 'dev_abc123',
      clientId: 'tab-1',
      sessionId: 'sess-1',
      connectionId: 'conn-1',
    },
    data: { label: 'boom' },
  })}\n`,
);

async function get(query: string, authorized = true): Promise<Response> {
  return fetch(`${base}/diagnostics/logs${query}`, {
    headers: authorized ? { authorization: 'Bearer diagnostics-owner-token' } : {},
  });
}

test('the endpoint requires the owner token', async () => {
  const response = await get('', false);
  assert.equal(response.status, 401);
});

test('an authorized read returns newest first with the effective limit', async () => {
  const response = await get('?limit=2');
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    entries: { msg: string; source?: string }[];
    limit: number;
    source: string;
  };
  assert.equal(body.limit, 2);
  assert.equal(body.source, 'server');
  assert.ok(body.entries.every((line) => line.source === 'server'));
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['http_error', 'turn_end'],
  );
});

test('limit is capped server-side', async () => {
  const response = await get('?limit=999999');
  const body = (await response.json()) as { limit: number; entries: unknown[] };
  assert.equal(body.limit, 1000);
  assert.equal(body.entries.length, 5);
});

test('role filters on the effective role and legacy server lines count as api', async () => {
  const api = await get('?role=api');
  const apiBody = (await api.json()) as { entries: { msg: string }[] };
  assert.deepEqual(
    apiBody.entries.map((line) => line.msg),
    ['http_error', 'turn_end', 'run_error', 'run_created', 'ws_connected'],
  );
  const supervisor = await get('?role=supervisor');
  const supervisorBody = (await supervisor.json()) as { entries: { msg: string }[] };
  assert.deepEqual(supervisorBody.entries, []);
});

test('cursor paging walks older lines without duplicates', async () => {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const response = await get(`?limit=2${suffix}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { entries: { msg: string }[]; nextCursor?: string };
    seen.push(...body.entries.map((line) => line.msg));
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  assert.deepEqual(seen, ['http_error', 'turn_end', 'run_error', 'run_created', 'ws_connected']);
  assert.equal(new Set(seen).size, seen.length);
});

test('runId filters to the run that wrote the line', async () => {
  const response = await get('?runId=run-a');
  const body = (await response.json()) as { entries: { msg: string; bindings: { runId: string } }[] };
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['run_error', 'run_created'],
  );
  assert.ok(body.entries.every((line) => line.bindings.runId === 'run-a'));
});

test('id filters on connection, client and run bindings', async () => {
  for (const id of ['conn-1', 'tab-1']) {
    const response = await get(`?id=${id}`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { entries: { msg: string }[] };
    assert.deepEqual(
      body.entries.map((line) => line.msg),
      ['ws_connected'],
      `id=${id}`,
    );
  }
  const byRun = await get('?id=run-a');
  const body = (await byRun.json()) as { entries: { msg: string }[] };
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['run_error', 'run_created'],
  );
});

test('level is a minimum severity', async () => {
  const response = await get('?level=warn');
  const body = (await response.json()) as { entries: { msg: string }[] };
  assert.deepEqual(
    body.entries.map((line) => line.msg),
    ['http_error', 'run_error'],
  );
});

test('an unknown level is a coded 4xx, not a silently empty answer', async () => {
  const response = await get('?level=loud');
  assert.equal(response.status, 400);
  const body = (await response.json()) as { code?: string };
  assert.equal(body.code, 'request_malformed');
});

test('source=client reads client.jsonl and filters on client bindings and time', async () => {
  const response = await get(
    '?source=client&clientId=tab-1&sessionId=sess-1&connectionId=conn-1&deviceId=dev_abc123&msg=console_error' +
      '&since=2026-01-01T00:00:05.000Z&until=2026-01-01T00:00:05.000Z',
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    source: string;
    entries: { msg: string; source: string; bindings: { clientId: string }; data: { label: string } }[];
  };
  assert.equal(body.source, 'client');
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0]?.msg, 'console_error');
  assert.equal(body.entries[0]?.source, 'client');
  assert.equal(body.entries[0]?.bindings.clientId, 'tab-1');
  assert.equal(body.entries[0]?.data.label, 'boom');

  const idRead = await get('?source=client&id=tab-1');
  const idBody = (await idRead.json()) as { entries: { msg: string }[] };
  assert.deepEqual(
    idBody.entries.map((line) => line.msg),
    ['console_error'],
  );
});

test('source=desktop reads JSONL desktop.log, skips legacy lines and flips status availability', async () => {
  writeFileSync(
    DESKTOP_LOG_FILE,
    [
      '2026-01-01T00:00:00.000Z window-created window=1 sinceStartMs=50',
      JSON.stringify({
        ts: '2026-01-01T00:00:01.000Z',
        level: 'info',
        msg: 'window_created',
        bindings: { module: 'desktop', windowId: 1 },
        data: { sinceStartMs: 50 },
      }),
    ].join('\n') + '\n',
  );
  try {
    const status = await jsonRequest('/diagnostics/status');
    assert.deepEqual(status.body.sources, { server: true, client: true, desktop: true });

    const response = await get('?source=desktop&msg=window_created');
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      source: string;
      entries: { msg: string; source: string; bindings: { windowId: number } }[];
    };
    assert.equal(body.source, 'desktop');
    assert.equal(body.entries.length, 1);
    assert.equal(body.entries[0]?.source, 'desktop');
    assert.equal(body.entries[0]?.bindings.windowId, 1);
  } finally {
    unlinkSync(DESKTOP_LOG_FILE);
  }
  const after = await jsonRequest('/diagnostics/status');
  assert.deepEqual(after.body.sources, { server: true, client: true, desktop: false });
});

test('malformed query parameters are rejected with request_malformed', async () => {
  const queries = [
    '?source=elsewhere',
    '?msg=Bad-Name',
    '?msg=' + 'a'.repeat(65),
    '?since=yesterday',
    '?until=2026-01-01',
    '?clientId=bad%20id',
    '?clientId=' + 'a'.repeat(65),
    '?id=' + 'a'.repeat(201),
    '?id=bad%00id',
    '?sessionId=bad%01id',
    '?connectionId=' + 'a'.repeat(201),
    '?deviceId=bad%7fid',
    '?runId=' + 'a'.repeat(201),
    '?msg=alpha&msg=beta',
    '?source=server&source=client',
    '?role=Bad-Role',
    '?role=api&role=supervisor',
    '?cursor=not-a-cursor',
  ];
  for (const query of queries) {
    const response = await get(query);
    assert.equal(response.status, 400, query);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, 'request_malformed', query);
  }
});

type StatusBody = {
  logLevel: {
    base: { source: string; default: string; modules: Record<string, string> };
    override: { default?: string; modules: Record<string, string>; expiresAt: string } | null;
    effective: { default: string; modules: Record<string, string> };
  };
  logDir: string;
  canControl: boolean;
  sources: { server: boolean; client: boolean; desktop: boolean };
  code?: string;
};

async function jsonRequest(
  route: string,
  options: { method?: string; body?: unknown; token?: string | null } = {},
): Promise<{ status: number; body: StatusBody }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? 'diagnostics-owner-token'}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as StatusBody };
}

test('status requires a token', async () => {
  const response = await jsonRequest('/diagnostics/status', { token: null });
  assert.equal(response.status, 401);
});

test('owner status reports the baseline, override, effective state and canControl', async () => {
  await jsonRequest('/diagnostics/log-level', { method: 'POST', body: { mode: 'base' } });
  const { status, body } = await jsonRequest('/diagnostics/status');
  assert.equal(status, 200);
  assert.equal(body.canControl, true);
  assert.equal(body.logDir, path.join(stateDir, 'logs'));
  assert.deepEqual(body.sources, { server: true, client: true, desktop: false });
  assert.deepEqual(body.logLevel.base, { source: 'default', default: 'info', modules: {} });
  assert.equal(body.logLevel.override, null);
  assert.deepEqual(body.logLevel.effective, { default: 'info', modules: {} });
});

test('a paired device can read status but cannot change the log level', async () => {
  await jsonRequest('/diagnostics/log-level', { method: 'POST', body: { mode: 'base' } });
  const status = await jsonRequest('/diagnostics/status', { token: pairedToken });
  assert.equal(status.status, 200);
  assert.equal(status.body.canControl, false);

  const post = await jsonRequest('/diagnostics/log-level', {
    method: 'POST',
    token: pairedToken,
    body: { mode: 'diagnostic', ttlSeconds: 30, default: 'debug' },
  });
  assert.equal(post.status, 403);
  assert.equal(post.body.code, 'local_only');

  const after = await jsonRequest('/diagnostics/status');
  assert.equal(after.body.logLevel.override, null);
});

test('diagnostic mode applies the preset, a custom override and resets to base', async () => {
  const before = Date.now();
  const preset = await jsonRequest('/diagnostics/log-level', {
    method: 'POST',
    body: { mode: 'diagnostic' },
  });
  assert.equal(preset.status, 200);
  assert.equal(preset.body.canControl, true);
  assert.deepEqual(preset.body.logLevel.override?.modules, { ws: 'debug', run: 'debug', client: 'debug' });
  assert.equal(preset.body.logLevel.override?.default, undefined);
  const expiresAt = Date.parse(preset.body.logLevel.override?.expiresAt ?? '');
  assert.ok(expiresAt >= before + 895_000 && expiresAt <= Date.now() + 905_000);
  assert.deepEqual(preset.body.logLevel.effective, {
    default: 'info',
    modules: { ws: 'debug', run: 'debug', client: 'debug' },
  });

  const current = await jsonRequest('/diagnostics/status');
  assert.deepEqual(current.body.logLevel, preset.body.logLevel);

  const custom = await jsonRequest('/diagnostics/log-level', {
    method: 'POST',
    body: { mode: 'diagnostic', ttlSeconds: 30, default: 'debug', modules: { ws: 'warn' } },
  });
  assert.equal(custom.status, 200);
  assert.equal(custom.body.logLevel.override?.default, 'debug');
  assert.deepEqual(custom.body.logLevel.override?.modules, { ws: 'warn' });
  assert.deepEqual(custom.body.logLevel.effective, { default: 'debug', modules: { ws: 'warn' } });

  const reset = await jsonRequest('/diagnostics/log-level', { method: 'POST', body: { mode: 'base' } });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.logLevel.override, null);
  assert.deepEqual(reset.body.logLevel.effective, { default: 'info', modules: {} });
});

test('log-level validation rejects malformed requests with request_malformed', async () => {
  await jsonRequest('/diagnostics/log-level', { method: 'POST', body: { mode: 'base' } });
  const invalidBodies: unknown[] = [
    { mode: 'other' },
    { mode: 'diagnostic', ttlSeconds: 29 },
    { mode: 'diagnostic', ttlSeconds: 3601 },
    { mode: 'diagnostic', ttlSeconds: 1.5 },
    { mode: 'diagnostic', ttlSeconds: '30' },
    { mode: 'diagnostic', default: 'loud' },
    { mode: 'diagnostic', modules: { desktop: 'debug' } },
    { mode: 'diagnostic', modules: { unknown: 'debug' } },
    { mode: 'diagnostic', modules: { ws: 'loud' } },
    { mode: 'diagnostic', modules: [] },
    { mode: 'diagnostic', extra: true },
    { mode: 'base', ttlSeconds: 30 },
    ['mode', 'diagnostic'],
  ];
  for (const body of invalidBodies) {
    const response = await jsonRequest('/diagnostics/log-level', { method: 'POST', body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.code, 'request_malformed', JSON.stringify(body));
  }
  const bare = await fetch(`${base}/diagnostics/log-level`, {
    method: 'POST',
    headers: { authorization: 'Bearer diagnostics-owner-token' },
  });
  assert.equal(bare.status, 400);
  assert.equal(((await bare.json()) as { code?: string }).code, 'request_malformed');

  const status = await jsonRequest('/diagnostics/status');
  assert.equal(status.body.logLevel.override, null);
});

test('an override expires back to the baseline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const set = await jsonRequest('/diagnostics/log-level', {
      method: 'POST',
      body: { mode: 'diagnostic', ttlSeconds: 30, default: 'debug' },
    });
    assert.equal(set.status, 200);
    assert.equal(set.body.logLevel.override?.default, 'debug');
    t.mock.timers.tick(30_000);
    const after = await jsonRequest('/diagnostics/status');
    assert.equal(after.body.logLevel.override, null);
    assert.deepEqual(after.body.logLevel.effective, { default: 'info', modules: {} });
  } finally {
    t.mock.timers.reset();
  }
});
