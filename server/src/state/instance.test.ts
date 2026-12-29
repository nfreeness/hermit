import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { processIdentityOf } from '../process/tree.js';

process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-instance-'));
process.env.HERMIT_TOKEN = 'instance-test-token';

const {
  SHUTDOWN_HEADER,
  acquireInstanceLock,
  claimInstance,
  probeInstance,
  readInstanceLock,
  releaseInstance,
  releaseInstanceLock,
} = await import('./instance.js');
const lockFile = path.join(process.env.HERMIT_STATE_DIR, 'instance.lock');

async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('a healthy Hermit answers as hermit', async () => {
  const instance = await serve((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ app: 'hermit' }));
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'hermit');
  } finally {
    await instance.close();
  }
});

test('a draining Hermit is not mistaken for a stranger on the port', async () => {
  const instance = await serve((_req, res) => {
    res.setHeader(SHUTDOWN_HEADER, '1');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ app: 'hermit' }));
  });
  try {
    assert.equal(
      await probeInstance(instance.port, 500),
      'shuttingDown',
      'knowing it is Hermit is what stops the caller from sweeping its children',
    );
  } finally {
    await instance.close();
  }
});

test('a non-Hermit response without the header is foreign', async () => {
  const instance = await serve((_req, res) => {
    res.statusCode = 503;
    res.end('busy');
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'foreign');
  } finally {
    await instance.close();
  }
});

test('a token rejection still counts as a live Hermit', async () => {
  const instance = await serve((_req, res) => {
    res.statusCode = 401;
    res.end('unauthorized');
  });
  try {
    assert.equal(await probeInstance(instance.port, 500), 'unauthorized');
  } finally {
    await instance.close();
  }
});

test('instance lock is created atomically, rejects a live owner and releases only its own file', () => {
  const own = processIdentityOf(process.pid);
  assert.ok(own, 'ps should identify the test process');
  const mine = { pid: process.pid, bootId: 'boot-own', startedAt: '2026-12-20T00:00:00.000Z' };
  const recorded = { ...mine, processStart: own.startToken };
  assert.equal(acquireInstanceLock(mine), true);
  assert.equal(existsSync(lockFile), true);
  assert.equal(statSync(lockFile).mode & 0o777, 0o600);
  assert.deepEqual(readInstanceLock(), { state: 'live', lock: recorded });
  assert.deepEqual(JSON.parse(readFileSync(lockFile, 'utf8')), recorded);

  releaseInstanceLock();
  assert.equal(existsSync(lockFile), false);
  assert.deepEqual(readInstanceLock(), { state: 'missing', lock: null });

  // A lock naming our live pid and start identity belongs to this process
  // (same pid, different boot): a second owner must not reclaim it.
  const foreign = {
    pid: process.pid,
    bootId: 'boot-other',
    startedAt: '2026-12-20T00:00:00.000Z',
    processStart: own.startToken,
  };
  writeFileSync(lockFile, `${JSON.stringify(foreign)}\n`);
  assert.equal(acquireInstanceLock(mine), false);
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).bootId, 'boot-other');
  unlinkSync(lockFile);
  assert.equal(acquireInstanceLock(foreign), true);
  // Rewritten by someone else: our release must leave the foreign lock alone.
  const replaced = { pid: 999_999, bootId: 'boot-replaced', startedAt: '2026-12-20T00:00:00.000Z' };
  writeFileSync(lockFile, `${JSON.stringify(replaced)}\n`);
  releaseInstanceLock();
  assert.equal(existsSync(lockFile), true);
  assert.deepEqual(JSON.parse(readFileSync(lockFile, 'utf8')), replaced);
  unlinkSync(lockFile);
});

test('a stale lock (dead pid, recycled pid, legacy non-Hermit or malformed) is reclaimed by the next owner', () => {
  const own = processIdentityOf(process.pid);
  assert.ok(own, 'ps should identify the test process');
  const mine = { pid: process.pid, bootId: 'boot-reclaim', startedAt: '2026-12-20T00:00:00.000Z' };
  const recorded = { ...mine, processStart: own.startToken };
  const staleLocks: Array<Record<string, unknown>> = [
    // Dead pid.
    { pid: 999_999, bootId: 'boot-dead', startedAt: '2026-12-19T00:00:00.000Z' },
    // Live pid (this test process) recycled after an older Hermit server: the
    // recorded start time no longer matches, so the claim is stale.
    {
      pid: process.pid,
      bootId: 'boot-recycled',
      startedAt: '2026-12-19T00:00:00.000Z',
      processStart: 'Fri Dec 19 00:00:00 2025',
    },
    // Legacy lock without processStart: this pid is alive but not a Hermit server.
    { pid: process.pid, bootId: 'boot-legacy', startedAt: new Date().toISOString() },
  ];
  for (const stale of staleLocks) {
    writeFileSync(lockFile, `${JSON.stringify(stale)}\n`);
    assert.equal(readInstanceLock().state, 'stale', JSON.stringify(stale));
    assert.equal(acquireInstanceLock(mine), true);
    assert.deepEqual(readInstanceLock(), { state: 'live', lock: recorded });
    releaseInstanceLock();
    assert.equal(existsSync(lockFile), false);
  }

  writeFileSync(lockFile, 'not-json\n');
  assert.equal(readInstanceLock().state, 'stale');
  assert.equal(acquireInstanceLock(mine), true);
  releaseInstanceLock();
  assert.equal(existsSync(lockFile), false);
});

test('server.json carries bootId when the runtime provides one and stays compatible without it', () => {
  const serverFile = path.join(process.env.HERMIT_STATE_DIR!, 'server.json');
  const runtime = {
    version: '0.2.2',
    buildId: 'build-1',
    pid: process.pid,
    pgid: process.pid,
    port: 8787,
    host: '127.0.0.1',
    bootId: 'boot-abc',
    startedAt: '2026-12-20T00:00:00.000Z',
    owner: 'cli',
    logFile: '',
  };
  claimInstance(runtime);
  const claimed = JSON.parse(readFileSync(serverFile, 'utf8')) as Record<string, unknown>;
  assert.equal(claimed.bootId, 'boot-abc');
  assert.equal(claimed.pid, process.pid);
  const own = processIdentityOf(process.pid);
  if (own) assert.equal(claimed.processStart, own.startToken);
  releaseInstance();
  assert.equal(existsSync(serverFile), false);

  const legacy = { ...runtime };
  delete (legacy as Partial<typeof legacy>).bootId;
  claimInstance(legacy);
  const legacyClaimed = JSON.parse(readFileSync(serverFile, 'utf8')) as Record<string, unknown>;
  assert.equal('bootId' in legacyClaimed, false);
  assert.equal('runtimeBuildKey' in legacyClaimed, false);
  assert.equal('runtimeBuiltAt' in legacyClaimed, false);
  assert.equal('runtimePlatform' in legacyClaimed, false);
  assert.equal('runtimeArch' in legacyClaimed, false);
  assert.equal('runtimeLauncher' in legacyClaimed, false);
  releaseInstance();

  claimInstance({
    ...runtime,
    runtimeBuildKey: 'runtimekey1234',
    runtimeBuiltAt: '2026-12-20T01:02:03.000Z',
    runtimePlatform: 'darwin',
    runtimeArch: 'arm64',
    runtimeLauncher: 'node',
  });
  const runtimeClaimed = JSON.parse(readFileSync(serverFile, 'utf8')) as Record<string, unknown>;
  assert.equal(runtimeClaimed.runtimeBuildKey, 'runtimekey1234');
  assert.equal(runtimeClaimed.runtimeBuiltAt, '2026-12-20T01:02:03.000Z');
  assert.equal(runtimeClaimed.runtimePlatform, 'darwin');
  assert.equal(runtimeClaimed.runtimeArch, 'arm64');
  assert.equal(runtimeClaimed.runtimeLauncher, 'node');
  releaseInstance();
});

test.after(() => {
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
});
