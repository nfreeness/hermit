import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import express from 'express';

/**
 * The export route reads the process log files from the configured state
 * directory, so the sandbox is installed before the module graph resolves
 * `STATE_DIR`. A non-owner CIDR lets the paired-device test reach the route
 * from a remote address through the same token gate the server uses.
 */
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-export-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'diagnostics-owner-token';
process.env.HERMIT_ALLOWED_SOURCES = '192.0.2.0/24';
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
const { BOOT_ID, CLIENT_LOG_FILE, DESKTOP_LOG_FILE, SERVER_LOG_FILE } = await import('../logging/index.js');
const { clearLogLevelOverride } = await import('../logging/config.js');
const { runDiagnosticsExport } = await import('../logging/diagnostics-export.js');

const deps = {
  runManager: {},
  transcript: { knownProjectPaths: () => [] },
  prompts: new PromptStore(stateDir),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {
    version: '9.9.9',
    buildId: 'build-export',
    pid: 4242,
    pgid: 4242,
    port: 18087,
    host: '127.0.0.1',
    startedAt: '2026-01-01T00:00:00.000Z',
    owner: 'cli',
    logFile: '',
  },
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
const ownerToken = process.env.HERMIT_TOKEN ?? '';

test.after(() => {
  server.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function line(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`;
}

function removeFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already absent */
  }
}

function writeFixtures(): void {
  mkdirSync(path.dirname(SERVER_LOG_FILE), { recursive: true });
  for (const file of [
    SERVER_LOG_FILE,
    `${SERVER_LOG_FILE}.1`,
    `${SERVER_LOG_FILE}.2`,
    `${SERVER_LOG_FILE}.3`,
    CLIENT_LOG_FILE,
    `${CLIENT_LOG_FILE}.1`,
    `${CLIENT_LOG_FILE}.2`,
    `${CLIENT_LOG_FILE}.3`,
    DESKTOP_LOG_FILE,
    `${DESKTOP_LOG_FILE}.1`,
    `${DESKTOP_LOG_FILE}.2`,
    `${DESKTOP_LOG_FILE}.3`,
    `${DESKTOP_LOG_FILE}.legacy`,
  ]) {
    removeFile(file);
  }

  writeFileSync(
    `${SERVER_LOG_FILE}.3`,
    line({ ts: '2025-12-31T23:59:55.000Z', level: 'info', msg: 'server_gen3', bindings: { module: 'server' } }),
  );
  writeFileSync(
    `${SERVER_LOG_FILE}.2`,
    line({ ts: '2025-12-31T23:59:56.000Z', level: 'debug', msg: 'server_gen2', bindings: { module: 'server' } }),
  );
  writeFileSync(
    `${SERVER_LOG_FILE}.1`,
    line({ ts: '2025-12-31T23:59:57.000Z', level: 'info', msg: 'server_gen1', bindings: { module: 'server' } }),
  );
  writeFileSync(
    SERVER_LOG_FILE,
    [
      'not a json line\n',
      '{"ts":"2026-01-01T00:00:01.000Z","level":"info"}\n',
      line({
        ts: '2026-01-01T00:00:01.000Z',
        level: 'info',
        msg: 'server_first',
        bindings: { module: 'server', runId: 'r1' },
      }),
      line({
        ts: '2026-01-01T00:00:05.000Z',
        level: 'warn',
        msg: 'server_mid',
        bindings: {
          module: 'server',
          runId: 'r1',
          token: 'demo-token-plain-1',
          detail: 'see sk-demo-key-12345',
        },
        data: {
          authorization: 'Bearer supersecrettoken',
          url: 'https://alice:demo-pass-67890@example.com/a?sig=demo-sig-abc',
        },
      }),
      line({
        ts: '2026-01-01T00:00:08.000Z',
        level: 'info',
        msg: 'server_tie',
        bindings: { module: 'server', runId: 'r2' },
      }),
      line({
        ts: '2026-01-01T00:00:09.000Z',
        level: 'error',
        msg: 'server_last',
        bindings: { module: 'server' },
      }),
      '{"ts":"2026-01-01T00:00:10.000Z","level":"info"',
    ].join(''),
  );

  writeFileSync(
    `${CLIENT_LOG_FILE}.1`,
    line({
      ts: '2026-01-01T00:00:02.000Z',
      level: 'info',
      msg: 'client_gen1',
      bindings: { module: 'client', deviceId: 'dev_abc123', clientId: 'tab-1' },
    }),
  );
  writeFileSync(
    CLIENT_LOG_FILE,
    [
      line({
        ts: '2026-01-01T00:00:04.000Z',
        level: 'warn',
        msg: 'console_error',
        bindings: { module: 'client', bootId: 'boot-1', deviceId: 'dev_abc123', clientId: 'tab-1' },
        data: { label: 'boom', message: 'boom Bearer clientsecret12345' },
      }),
      line({
        ts: '2026-01-01T00:00:07.000Z',
        level: 'info',
        msg: 'ws_open',
        bindings: { module: 'client', deviceId: 'dev_abc123', clientId: 'tab-1' },
      }),
      line({
        ts: '2026-01-01T00:00:08.000Z',
        level: 'info',
        msg: 'client_tie',
        bindings: { module: 'client', deviceId: 'dev_abc123' },
      }),
    ].join(''),
  );

  writeFileSync(
    DESKTOP_LOG_FILE,
    [
      '2026-01-01T00:00:00.000Z window-created window=1 sinceStartMs=50\n',
      line({
        ts: '2026-01-01T00:00:06.000Z',
        level: 'info',
        msg: 'window_created',
        bindings: { module: 'desktop', windowId: 1 },
        data: { sinceStartMs: 50 },
      }),
    ].join(''),
  );
}

const EXPECTED_ORDER = [
  'server_gen3',
  'server_gen2',
  'server_gen1',
  'server_first',
  'client_gen1',
  'console_error',
  'server_mid',
  'window_created',
  'ws_open',
  'server_tie',
  'client_tie',
  'server_last',
];

const EXPECTED_SOURCES = [
  'server',
  'server',
  'server',
  'server',
  'client',
  'client',
  'server',
  'desktop',
  'client',
  'server',
  'client',
  'server',
];

test.beforeEach(() => {
  clearLogLevelOverride();
  writeFixtures();
});

interface ExportEntry {
  source: string;
  ts: string;
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
}

interface ExportManifest {
  kind: string;
  formatVersion: number;
  generatedAt: string;
  instance: Record<string, unknown>;
  logLevel: {
    base: { source: string; default: string; modules: Record<string, string> };
    override: { default?: string; modules: Record<string, string>; expiresAt: string } | null;
  };
  sources: Record<string, { entries: number; truncated: boolean; available: boolean }>;
  notes: string[];
}

function parseExport(buffer: Buffer): { manifest: ExportManifest; entries: ExportEntry[]; text: string } {
  const text = gunzipSync(buffer).toString('utf8');
  const lines = text.split('\n');
  assert.equal(lines[lines.length - 1], '');
  lines.pop();
  assert.ok(lines.length >= 1);
  const manifest = JSON.parse(lines[0]!) as ExportManifest;
  const entries = lines.slice(1).map((value) => JSON.parse(value) as ExportEntry);
  return { manifest, entries, text };
}

async function fetchExport(
  query = '',
  options: { token?: string | null; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? ownerToken}`;
  return fetch(`${base}/diagnostics/export${query}`, { headers });
}

test('export requires a token and is owner-only', async () => {
  const unauthorized = await fetch(`${base}/diagnostics/export`);
  assert.equal(unauthorized.status, 401);

  const paired = await fetchExport('', { token: pairedToken });
  assert.equal(paired.status, 403);
  const pairedBody = (await paired.json()) as { code?: string };
  assert.equal(pairedBody.code, 'local_only');

  // A paired device arriving from another machine through the trusted proxy
  // header reaches the route and is refused there as well.
  const remotePaired = await fetchExport('', {
    token: pairedToken,
    headers: { 'x-forwarded-for': '192.0.2.10' },
  });
  assert.equal(remotePaired.status, 403);
  assert.equal(((await remotePaired.json()) as { code?: string }).code, 'local_only');

  // The owner key itself is not accepted from a non-local address.
  const remoteOwner = await fetchExport('', { headers: { 'x-forwarded-for': '192.0.2.10' } });
  assert.equal(remoteOwner.status, 401);
});

test('owner export streams gzip NDJSON with a complete manifest and ordered merged entries', async () => {
  const before = Date.now();
  const response = await fetchExport();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/gzip');
  assert.match(
    response.headers.get('content-disposition') ?? '',
    /^attachment; filename="hermit-diagnostics-\d{8}-\d{6}\.jsonl\.gz"$/,
  );
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const { manifest, entries, text } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.equal(manifest.kind, 'manifest');
  assert.equal(manifest.formatVersion, 1);
  const generated = Date.parse(manifest.generatedAt);
  assert.ok(Number.isFinite(generated) && generated >= before - 1000 && generated <= Date.now() + 1000);
  assert.deepEqual(manifest.instance, {
    port: 18087,
    pid: 4242,
    owner: 'cli',
    buildId: 'build-export',
    bootId: BOOT_ID,
    appVersion: '9.9.9',
    stateDir,
  });
  assert.deepEqual(manifest.notes, ['credentials redacted']);
  assert.deepEqual(manifest.logLevel.base, { source: 'default', default: 'info', modules: {} });
  assert.equal(manifest.logLevel.override, null);
  assert.deepEqual(manifest.sources, {
    server: { entries: 7, truncated: false, available: true },
    client: { entries: 4, truncated: false, available: true },
    desktop: { entries: 1, truncated: false, available: true },
  });

  assert.deepEqual(
    entries.map((entry) => entry.msg),
    EXPECTED_ORDER,
  );
  assert.deepEqual(
    entries.map((entry) => entry.source),
    EXPECTED_SOURCES,
  );
  for (const entry of entries) {
    assert.equal(typeof entry.ts, 'string');
    assert.equal(typeof entry.level, 'string');
    assert.equal(typeof entry.msg, 'string');
    assert.equal(typeof entry.bindings, 'object');
    assert.equal('kind' in entry, false);
  }
  const times = entries.map((entry) => Date.parse(entry.ts));
  assert.deepEqual(
    times,
    [...times].sort((left, right) => left - right),
  );
  // Same-timestamp lines break ties by source order (server before client).
  assert.ok(
    entries.findIndex((entry) => entry.msg === 'server_tie') < entries.findIndex((entry) => entry.msg === 'client_tie'),
  );

  const mid = entries.find((entry) => entry.msg === 'server_mid');
  assert.ok(mid);
  assert.equal(mid.bindings.token, '[redacted]');
  assert.equal(mid.bindings.detail, 'see sk-[redacted]');
  assert.equal(mid.data?.authorization, '[redacted]');
  assert.equal(mid.data?.url, 'https://[redacted]@example.com/a?sig=[redacted]');
  const consoleError = entries.find((entry) => entry.msg === 'console_error');
  assert.ok(consoleError);
  assert.equal(consoleError.data?.message, 'boom Bearer [redacted]');

  for (const secret of [
    'demo-token-plain-1',
    'sk-demo-key-12345',
    'supersecrettoken',
    'demo-pass-67890',
    'demo-sig-abc',
    'clientsecret12345',
  ]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('export re-redacts credential patterns inside msg', async () => {
  for (const suffix of ['', '.1', '.2', '.3']) removeFile(`${SERVER_LOG_FILE}${suffix}`);
  writeFileSync(
    SERVER_LOG_FILE,
    line({
      ts: '2026-01-01T00:00:00.000Z',
      level: 'warn',
      msg: 'leak token=demo-token-12345',
      bindings: {},
    }),
  );
  const response = await fetchExport('?sources=server');
  assert.equal(response.status, 200);
  const { entries, text } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.msg, 'leak token=[redacted]');
  assert.equal(text.includes('demo-token-12345'), false);
});

test('sources selects sources, marks the rest unavailable and tolerates missing files', async () => {
  const response = await fetchExport('?sources=server,desktop');
  assert.equal(response.status, 200);
  const { manifest, entries } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(manifest.sources, {
    server: { entries: 7, truncated: false, available: true },
    client: { entries: 0, truncated: false, available: false },
    desktop: { entries: 1, truncated: false, available: true },
  });
  assert.equal(entries.length, 8);
  assert.ok(entries.every((entry) => entry.source === 'server' || entry.source === 'desktop'));

  removeFile(DESKTOP_LOG_FILE);
  const missing = await fetchExport();
  assert.equal(missing.status, 200);
  const parsed = parseExport(Buffer.from(await missing.arrayBuffer()));
  assert.deepEqual(parsed.manifest.sources.desktop, { entries: 0, truncated: false, available: false });
  assert.equal(parsed.entries.length, 11);
  assert.ok(parsed.entries.some((entry) => entry.source === 'client'));
});

test('since and until bound exported entries inclusively', async () => {
  const response = await fetchExport('?sources=server&since=2025-12-31T23:59:57.000Z&until=2026-01-01T00:00:05.000Z');
  assert.equal(response.status, 200);
  const { manifest, entries } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.equal(manifest.sources.server.entries, 3);
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    ['server_gen1', 'server_first', 'server_mid'],
  );
});

test('malformed export query parameters are rejected with request_malformed', async () => {
  const queries = [
    '?sources=elsewhere',
    '?sources=server,elsewhere',
    '?sources=server,',
    '?sources=server&sources=client',
    '?since=yesterday',
    '?until=2026-01-01',
    '?since=not-a-time',
    '?since=2026-01-01T00:00:00.000Z&since=2026-01-01T00:00:00.000Z',
  ];
  for (const query of queries) {
    const response = await fetchExport(query);
    assert.equal(response.status, 400, query);
    const body = (await response.json()) as { code?: string };
    assert.equal(body.code, 'request_malformed', query);
  }
});

test('the manifest reflects the current log-level override', async () => {
  const set = await fetch(`${base}/diagnostics/log-level`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'diagnostic', ttlSeconds: 30 }),
  });
  assert.equal(set.status, 200);
  const response = await fetchExport('?sources=server');
  assert.equal(response.status, 200);
  const { manifest } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(manifest.logLevel.base, { source: 'default', default: 'info', modules: {} });
  assert.deepEqual(manifest.logLevel.override?.modules, { ws: 'debug', run: 'debug', client: 'debug' });
  assert.equal(typeof manifest.logLevel.override?.expiresAt, 'string');
});

test('large multi-generation multi-source export is merged by timestamp within a bounded time', async () => {
  const baseMs = Date.parse('2026-02-01T00:00:00.000Z');
  const serverCount = 20_000;
  const clientCount = 2_000;
  const perGeneration = serverCount / 4;
  const generationFiles = [`${SERVER_LOG_FILE}.3`, `${SERVER_LOG_FILE}.2`, `${SERVER_LOG_FILE}.1`, SERVER_LOG_FILE];
  const expected: Array<{ ts: string; msg: string; source: string }> = [];
  for (let generation = 0; generation < 4; generation += 1) {
    const lines: string[] = [];
    for (let index = 0; index < perGeneration; index += 1) {
      const sequence = generation * perGeneration + index;
      const ts = new Date(baseMs + sequence * 10_000).toISOString();
      const msg = `server_${sequence}`;
      lines.push(line({ ts, level: 'info', msg, bindings: { module: 'server', seq: sequence } }));
      expected.push({ ts, msg, source: 'server' });
    }
    writeFileSync(generationFiles[generation]!, lines.join(''));
  }
  const clientLines: string[] = [];
  for (let index = 0; index < clientCount; index += 1) {
    const ts = new Date(baseMs + index * 10_000 + 5_000).toISOString();
    const msg = `client_${index}`;
    clientLines.push(line({ ts, level: 'info', msg, bindings: { module: 'client', seq: index } }));
    expected.push({ ts, msg, source: 'client' });
  }
  writeFileSync(CLIENT_LOG_FILE, clientLines.join(''));
  for (const suffix of ['.1', '.2', '.3']) {
    removeFile(`${CLIENT_LOG_FILE}${suffix}`);
    removeFile(`${DESKTOP_LOG_FILE}${suffix}`);
  }
  removeFile(DESKTOP_LOG_FILE);
  expected.sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts));

  const startedAt = Date.now();
  const response = await fetchExport();
  assert.equal(response.status, 200);
  const buffer = Buffer.from(await response.arrayBuffer());
  const elapsedMs = Date.now() - startedAt;
  const { manifest, entries } = parseExport(buffer);
  assert.ok(elapsedMs < 10_000, `export took ${elapsedMs}ms`);
  assert.equal(manifest.sources.server.entries, serverCount);
  assert.equal(manifest.sources.client.entries, clientCount);
  assert.equal(manifest.sources.server.truncated, false);
  assert.equal(entries.length, expected.length);
  assert.deepEqual(
    entries.map((entry) => ({ ts: entry.ts, msg: entry.msg, source: entry.source })),
    expected,
  );
});

test('a source larger than 20 MiB drops the oldest bytes and reports truncated', async () => {
  for (const suffix of ['', '.1', '.2', '.3']) removeFile(`${SERVER_LOG_FILE}${suffix}`);
  const total = 220;
  const baseMs = Date.parse('2026-03-01T00:00:00.000Z');
  const lines: string[] = [];
  for (let index = 0; index < total; index += 1) {
    lines.push(
      line({
        ts: new Date(baseMs + index * 1000).toISOString(),
        level: 'info',
        msg: `big_${index}`,
        bindings: { module: 'server' },
        data: { pad: 'x'.repeat(100_000) },
      }),
    );
  }
  const payload = lines.join('');
  assert.ok(Buffer.byteLength(payload) > 20 * 1024 * 1024);
  writeFileSync(SERVER_LOG_FILE, payload);

  const response = await fetchExport('?sources=server');
  assert.equal(response.status, 200);
  const { manifest, entries } = parseExport(Buffer.from(await response.arrayBuffer()));
  assert.equal(manifest.sources.server.available, true);
  assert.equal(manifest.sources.server.truncated, true);
  assert.equal(entries.length, manifest.sources.server.entries);
  assert.ok(entries.length > 0 && entries.length < total);
  assert.equal(entries[entries.length - 1]?.msg, 'big_219');
  assert.equal(
    entries.some((entry) => entry.msg === 'big_0'),
    false,
  );
  const times = entries.map((entry) => Date.parse(entry.ts));
  for (let index = 1; index < times.length; index += 1) {
    assert.ok(times[index]! > times[index - 1]!);
  }
});

test('per-source and total byte caps keep the newest lines and flag truncation', async () => {
  const dir = mkdtempSync(path.join(stateDir, 'caps-'));
  const files = {
    server: path.join(dir, 'server.jsonl'),
    client: path.join(dir, 'client.jsonl'),
    desktop: path.join(dir, 'desktop.log'),
  };
  for (const source of ['server', 'client', 'desktop'] as const) {
    const lines: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      lines.push(
        line({
          ts: `2026-01-01T00:00:0${index}.000Z`,
          level: 'info',
          msg: `${source}_${index}`,
          bindings: { module: source },
        }),
      );
    }
    writeFileSync(files[source], lines.join(''));
  }
  const written: string[] = [];
  const manifest = await runDiagnosticsExport({
    sources: ['server', 'client', 'desktop'],
    files,
    keep: 0,
    maxBytesPerSource: 350,
    maxTotalBytes: 550,
    generatedAt: '2026-01-01T01:02:03.000Z',
    instance: { port: 8787, pid: 1, owner: 'cli', buildId: '', bootId: 'boot', stateDir: dir },
    logLevel: { base: { source: 'default', default: 'info', modules: {} }, override: null },
    write: async (value) => {
      written.push(value);
    },
  });
  const entries = written.slice(1).map((value) => JSON.parse(value) as { source: string; msg: string });
  const serverMsgs = entries.filter((entry) => entry.source === 'server').map((entry) => entry.msg);
  const clientMsgs = entries.filter((entry) => entry.source === 'client').map((entry) => entry.msg);
  assert.equal(manifest.sources.server.entries, serverMsgs.length);
  assert.equal(manifest.sources.client.entries, clientMsgs.length);
  assert.equal(manifest.sources.server.truncated, true);
  assert.equal(manifest.sources.client.truncated, true);
  assert.equal(manifest.sources.desktop.entries, 0);
  assert.equal(manifest.sources.desktop.truncated, true);
  assert.equal(manifest.sources.desktop.available, true);
  assert.ok(serverMsgs.includes('server_9'));
  assert.equal(serverMsgs.includes('server_0'), false);
  assert.ok(clientMsgs.includes('client_9'));
  assert.equal(clientMsgs.includes('client_0'), false);
  assert.ok(serverMsgs.length > 0 && clientMsgs.length > 0);
  assert.equal(entries.length, serverMsgs.length + clientMsgs.length);
});

test('supervised export folds api and supervisor role logs under the server source', async () => {
  const roleDir = path.dirname(SERVER_LOG_FILE);
  const apiRoleFile = path.join(roleDir, 'api-api-export.jsonl');
  const supervisorRoleFile = path.join(roleDir, 'supervisor-sup-export.jsonl');
  writeFileSync(
    apiRoleFile,
    line({
      ts: '2026-01-01T00:00:02.500Z',
      level: 'info',
      msg: 'api_role_entry',
      bindings: { module: 'server', role: 'api' },
    }),
  );
  writeFileSync(
    supervisorRoleFile,
    line({
      ts: '2026-01-01T00:00:08.500Z',
      level: 'info',
      msg: 'supervisor_role_entry',
      bindings: { module: 'server', role: 'supervisor' },
    }),
  );

  const supervisedApp = express();
  supervisedApp.use('/api', async (req, res, next) => {
    const access = await checkHttpAccess(req);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error ?? 'unauthorized' });
      return;
    }
    next();
  });
  supervisedApp.use('/api', apiRouter({ ...deps, supervised: true }));
  const supervisedServer = supervisedApp.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => supervisedServer.once('listening', resolve));
  const supervisedBase = `http://127.0.0.1:${(supervisedServer.address() as AddressInfo).port}/api`;
  try {
    const legacyResponse = await fetchExport('?sources=server');
    const legacy = parseExport(Buffer.from(await legacyResponse.arrayBuffer()));
    assert.equal(
      legacy.entries.some((entry) => entry.msg === 'api_role_entry'),
      false,
    );
    assert.equal(legacy.manifest.sources.server.entries, 7);

    const response = await fetch(`${supervisedBase}/diagnostics/export?sources=server`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(response.status, 200);
    const { manifest, entries } = parseExport(Buffer.from(await response.arrayBuffer()));
    assert.equal(manifest.sources.server.entries, 9);
    assert.ok(entries.every((entry) => entry.source === 'server'));
    assert.deepEqual(
      entries.map((entry) => entry.msg),
      [
        'server_gen3',
        'server_gen2',
        'server_gen1',
        'server_first',
        'api_role_entry',
        'server_mid',
        'server_tie',
        'supervisor_role_entry',
        'server_last',
      ],
    );
  } finally {
    await new Promise<void>((resolve) => supervisedServer.close(() => resolve()));
    removeFile(apiRoleFile);
    removeFile(supervisorRoleFile);
  }
});
