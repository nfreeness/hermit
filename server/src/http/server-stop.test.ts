import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-server-stop-route-'));
const logFile = path.join(stateDir, 'stop-log.jsonl');
const OWNER_TOKEN = 'stop-route-owner-token-0001';
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = OWNER_TOKEN;
process.env.HERMIT_ALLOWED_SOURCES = '192.168.50.0/24';

const { apiRouter } = await import('./api.js');
const { createApiGate } = await import('./gate.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { Logger } = await import('../logging/logger.js');
const { addDevice } = await import('../state/devices.js');
const { applyPublicState, resetPublicStateForTests } = await import('../state/public-access.js');
const { flushAudit } = await import('../state/audit.js');

interface Counts {
  activeRuns: number;
  activeTasks: number;
  activeTerminals: number;
}

const stopLog = new Logger({ file: logFile, level: 'info', scope: 'http' }, { bootId: 'stop-test' });

function readJsonLines(file: string): Array<Record<string, any>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

type StopInfo = { confirmed: boolean; intent?: 'switch' } & Counts;

interface AppOptions {
  counts?: Partial<Counts>;
  draining?: boolean;
  runtime?: Record<string, unknown>;
  onStop?: (info: StopInfo) => void;
}

async function makeApp(options: AppOptions = {}): Promise<{
  port: number;
  close: () => Promise<void>;
  stops: StopInfo[];
}> {
  const counts: Counts = {
    activeRuns: options.counts?.activeRuns ?? 0,
    activeTasks: options.counts?.activeTasks ?? 0,
    activeTerminals: options.counts?.activeTerminals ?? 0,
  };
  const stops: StopInfo[] = [];
  const deps = {
    runManager: {
      openRunCount: () => counts.activeRuns,
      drainableRunCount: () => counts.activeRuns,
      activeTaskCount: () => counts.activeTasks,
    },
    transcript: { knownProjectPaths: () => [] },
    prompts: new PromptStore(stateDir),
    broadcast: () => {},
    notifySessionsChanged: () => {},
    runtime: {
      version: '9.9.9',
      buildId: 'build-stop',
      pid: 4321,
      pgid: 4321,
      port: 8787,
      host: '127.0.0.1',
      bootId: 'boot-stop',
      startedAt: '2026-12-20T00:00:00.000Z',
      owner: 'cli',
      logFile: '',
      ...options.runtime,
    },
    rotateAccessToken: async () => ({ token: '' }),
    revokeDevice: async () => null,
    refreshPublicMode: async () => {},
    activeTerminals: () => counts.activeTerminals,
    requestStop: (info: StopInfo) => {
      stops.push(info);
      options.onStop?.(info);
    },
    stopLog,
  };
  const app = express();
  app.use('/api', createApiGate({ isDraining: () => options.draining === true }));
  app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    res.status(400).json({ error: '请求格式错误', code: 'request_malformed' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    stops,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Record<string, any>;
  text: string;
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<RawResponse> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/api/health',
        headers: {
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => {
          let body: Record<string, any> = {};
          try {
            body = text ? (JSON.parse(text) as Record<string, any>) : {};
          } catch {
            body = {};
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function privateEntry(): void {
  applyPublicState({ funnelOrigins: [], envOrigins: [], probeOk: true, tailnetHttpsHosts: [] });
}

function publicEntry(): void {
  applyPublicState({
    funnelOrigins: ['https://box-1.tailnet-example.ts.net'],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: ['box-1.tailnet-example.ts.net'],
  });
}

let deviceToken = '';
test.before(async () => {
  privateEntry();
  const paired = await addDevice('stop route test device');
  assert.ok(paired);
  deviceToken = paired.token;
});

test.after(async () => {
  resetPublicStateForTests();
  await flushAudit();
  rmSync(stateDir, { recursive: true, force: true });
});

test('the global gate rejects missing/wrong tokens before the route', async () => {
  const app = await makeApp();
  try {
    const missing = await rawRequest(app.port, { method: 'POST', path: '/api/server/stop' });
    assert.equal(missing.status, 401);
    const wrong = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(app.stops.length, 0);
  } finally {
    await app.close();
  }
});

test('the route rejects query tokens, device keys, remote sources and public hosts with local_owner_required', async () => {
  const app = await makeApp();
  try {
    const queryToken = await rawRequest(app.port, {
      method: 'POST',
      path: `/api/server/stop?token=${OWNER_TOKEN}`,
    });
    assert.equal(queryToken.status, 403);
    assert.equal(queryToken.body.code, 'local_owner_required');

    const device = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(device.status, 403);
    assert.equal(device.body.code, 'local_owner_required');

    // Device keys may be used remotely, so the global gate admits them; the
    // route still refuses anything that is not this machine's owner header.
    const xff = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${deviceToken}`, 'x-forwarded-for': '100.64.0.10' },
    });
    assert.equal(xff.status, 403);
    assert.equal(xff.body.code, 'local_owner_required');

    // The owner key from a forwarded remote address is stopped at the gate.
    const remoteOwner = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'x-forwarded-for': '100.64.0.10' },
    });
    assert.equal(remoteOwner.status, 401);

    publicEntry();
    const publicHost = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: {
        host: 'box-1.tailnet-example.ts.net',
        authorization: `Bearer ${deviceToken}`,
      },
    });
    assert.equal(publicHost.status, 403);
    assert.equal(publicHost.body.code, 'local_owner_required');
    const publicOwner = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: {
        host: 'box-1.tailnet-example.ts.net',
        authorization: `Bearer ${OWNER_TOKEN}`,
      },
    });
    assert.equal(publicOwner.status, 401);
    privateEntry();

    assert.equal(app.stops.length, 0);
  } finally {
    await app.close();
  }
});

test('source and Origin refusals happen at the gate without a route audit', async () => {
  const app = await makeApp();
  try {
    const source = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'x-forwarded-for': '203.0.113.9' },
    });
    assert.equal(source.status, 403);
    assert.equal(source.body.code, undefined);

    const origin = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, origin: 'https://evil.example' },
    });
    assert.equal(origin.status, 403);
    assert.equal(origin.body.code, undefined);
    assert.equal(app.stops.length, 0);
  } finally {
    await app.close();
  }
});

test('idle local owner header stops after replying, with bootId and pid in the response', async () => {
  const app = await makeApp();
  try {
    const response = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true, stopping: true, pid: 4321, bootId: 'boot-stop' });
    assert.equal(app.stops.length, 1);
    assert.deepEqual(app.stops[0], { confirmed: false, activeRuns: 0, activeTasks: 0, activeTerminals: 0 });
  } finally {
    await app.close();
  }
});

test('busy requires confirm:true and returns counts on 409', async () => {
  const cases: Array<Partial<Counts>> = [{ activeRuns: 1 }, { activeTasks: 2 }, { activeTerminals: 3 }];
  for (const counts of cases) {
    const app = await makeApp({ counts });
    try {
      const rejected = await rawRequest(app.port, {
        method: 'POST',
        path: '/api/server/stop',
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
        body: {},
      });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body.code, 'server_busy');
      assert.equal(rejected.body.activeRuns, counts.activeRuns ?? 0);
      assert.equal(rejected.body.activeTasks, counts.activeTasks ?? 0);
      assert.equal(rejected.body.activeTerminals, counts.activeTerminals ?? 0);
      assert.equal(app.stops.length, 0);

      const confirmed = await rawRequest(app.port, {
        method: 'POST',
        path: '/api/server/stop',
        headers: { authorization: `Bearer ${OWNER_TOKEN}` },
        body: { confirm: true },
      });
      assert.equal(confirmed.status, 200);
      assert.equal(app.stops.length, 1);
      assert.equal(app.stops[0]?.confirmed, true);
    } finally {
      await app.close();
    }
  }
});

test('draining returns 503 server_draining for stop while health keeps the shutdown header', async () => {
  const app = await makeApp({ draining: true });
  try {
    const stop = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(stop.status, 503);
    assert.equal(stop.body.code, 'server_draining');
    assert.equal(app.stops.length, 0);

    const health = await rawRequest(app.port, {
      path: '/api/health',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers['x-hermit-shutting-down'], '1');
    assert.equal(health.body.bootId, 'boot-stop');
    assert.equal(health.body.activeTerminals, 0);
  } finally {
    await app.close();
  }
});

test('switch intent is forwarded only when whitelisted; unknown intents fall back to a plain stop', async () => {
  const app = await makeApp();
  try {
    const plain = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      body: { intent: 'reboot' },
    });
    assert.equal(plain.status, 200);
    assert.equal('intent' in plain.body, false);
    assert.deepEqual(app.stops[0], { confirmed: false, activeRuns: 0, activeTasks: 0, activeTerminals: 0 });

    const switching = await rawRequest(app.port, {
      method: 'POST',
      path: '/api/server/stop',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      body: { intent: 'switch' },
    });
    assert.equal(switching.status, 200);
    assert.deepEqual(app.stops[1], {
      confirmed: false,
      intent: 'switch',
      activeRuns: 0,
      activeTasks: 0,
      activeTerminals: 0,
    });
  } finally {
    await app.close();
  }
});

test('health reports runtime identity only when the runtime provides it', async () => {
  const plain = await makeApp();
  try {
    const health = await rawRequest(plain.port, {
      path: '/api/health',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal('runtimeBuildKey' in health.body, false);
    assert.equal('runtimeBuiltAt' in health.body, false);
    assert.equal('runtimePlatform' in health.body, false);
    assert.equal('runtimeArch' in health.body, false);
    assert.equal('runtimeLauncher' in health.body, false);
  } finally {
    await plain.close();
  }
  const withIdentity = await makeApp({
    runtime: {
      runtimeBuildKey: 'runtimekey1234',
      runtimeBuiltAt: '2026-12-20T00:00:00.000Z',
      runtimePlatform: 'darwin',
      runtimeArch: 'arm64',
      runtimeLauncher: 'node',
    },
  });
  try {
    const health = await rawRequest(withIdentity.port, {
      path: '/api/health',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(health.body.runtimeBuildKey, 'runtimekey1234');
    assert.equal(health.body.runtimeBuiltAt, '2026-12-20T00:00:00.000Z');
    assert.equal(health.body.runtimePlatform, 'darwin');
    assert.equal(health.body.runtimeArch, 'arm64');
    assert.equal(health.body.runtimeLauncher, 'node');
  } finally {
    await withIdentity.close();
  }
});

test('health and meta carry bootId, activeTerminals and the server_stop capability', async () => {
  const healthy = await makeApp({ counts: { activeTerminals: 4 } });
  try {
    const health = await rawRequest(healthy.port, {
      path: '/api/health',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(health.body.activeTerminals, 4);
    assert.equal(health.body.bootId, 'boot-stop');
    const meta = await rawRequest(healthy.port, {
      path: '/api/meta',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.ok((meta.body.capabilities as string[]).includes('server_stop'));
  } finally {
    await healthy.close();
  }
  const draining = await makeApp({ counts: { activeTerminals: 4 }, draining: true });
  try {
    const health = await rawRequest(draining.port, {
      path: '/api/health',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(health.status, 200);
    assert.equal(health.body.activeTerminals, 4);
    assert.equal(health.body.bootId, 'boot-stop');
    assert.equal(health.headers['x-hermit-shutting-down'], '1');
  } finally {
    await draining.close();
  }
});

test('audit and structured logs record decisions without any token', async () => {
  await flushAudit();
  await stopLog.flush();
  const auditLines = readJsonLines(path.join(stateDir, 'audit.log'));
  const requested = auditLines.filter((line) => line.event === 'server.stop_requested');
  assert.ok(requested.length >= 1);
  for (const line of requested) {
    assert.equal(line.actor, 'local_owner');
    assert.equal(typeof line.activeRuns, 'number');
    assert.equal(typeof line.activeTasks, 'number');
    assert.equal(typeof line.activeTerminals, 'number');
    assert.equal(typeof line.confirmed, 'boolean');
  }
  const rejected = auditLines.filter((line) => line.event === 'server.stop_rejected');
  assert.ok(rejected.some((line) => line.reason === 'not_local_owner'));
  assert.ok(rejected.some((line) => line.reason === 'busy'));

  const logs = readJsonLines(logFile);
  assert.ok(logs.some((line) => line.msg === 'server_stop_requested' && line.data?.reason === 'api'));
  assert.ok(
    logs.some(
      (line) =>
        line.msg === 'server_stop_requested' && line.data?.reason === 'switch' && line.data?.intent === 'switch',
    ),
  );
  assert.ok(
    requested.some((line) => line.intent === 'switch' && line.confirmed === false),
    'switch intent is recorded in the audit event',
  );
  assert.ok(logs.some((line) => line.msg === 'server_stop_rejected' && line.data?.reason === 'not_local_owner'));
  assert.ok(logs.some((line) => line.msg === 'server_stop_rejected' && line.data?.reason === 'busy'));

  const auditText = readFileSync(path.join(stateDir, 'audit.log'), 'utf8');
  const logText = readFileSync(logFile, 'utf8');
  for (const text of [auditText, logText]) {
    assert.equal(text.includes(OWNER_TOKEN), false);
    assert.equal(text.includes(deviceToken), false);
  }
});
