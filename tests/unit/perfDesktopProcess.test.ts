import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isIsolatedHome, stopServerForHome } from '../../scripts/perf-desktop-process.mjs';

async function waitForFile(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting for ${file}`);
}

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKill(pid: number | null | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function writeHermitServerScript(dir: string, source: string): string {
  const file = path.join(dir, 'server', 'src', 'index.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}

function spawnFakeServer(script: string, env: Record<string, string>) {
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  child.unref();
  return child;
}

test('isIsolatedHome only allows temporary acceptance state directories', () => {
  const homeDir = os.homedir();
  assert.equal(isIsolatedHome(''), false);
  assert.equal(isIsolatedHome(null), false);
  assert.equal(isIsolatedHome(undefined), false);
  assert.equal(isIsolatedHome(path.parse(homeDir).root), false);
  assert.equal(isIsolatedHome(homeDir), false);
  assert.equal(isIsolatedHome(path.join(homeDir, '.hermit-ai')), false);
  assert.equal(isIsolatedHome(path.join(homeDir, '.hermit-ai', 'logs')), false);
  assert.equal(isIsolatedHome(path.join(homeDir, '.hermit-ai-dev')), false);
  assert.equal(isIsolatedHome(path.join(homeDir, '.hermit-ai-dev', 'nested')), false);
  assert.equal(isIsolatedHome(path.join(homeDir, '.hermit-ai', '..', '.hermit-ai')), false);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-perf-isolated-'));
  try {
    assert.equal(isIsolatedHome(temp), true);
    assert.equal(isIsolatedHome(path.join(temp, 'home')), true);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('stopServerForHome prefers the local owner stop API with confirm:true and waits for pid exit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-perf-api-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const trigger = path.join(dir, 'trigger');
  const ready = path.join(dir, 'ready');
  const signalMarker = path.join(dir, 'signal');
  const requests: Array<{ method?: string; url?: string; authorization?: string; body: string }> = [];
  let childPid: number | null = null;
  let childExit: Promise<number | null> | null = null;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += String(chunk);
    });
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined,
        body,
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, stopped: true }));
      fs.writeFileSync(trigger, '1');
    });
  });
  try {
    const script = writeHermitServerScript(
      dir,
      `import fs from 'node:fs';
const trigger = process.env.FAKE_TRIGGER;
const signalMarker = process.env.FAKE_SIGNAL;
fs.writeFileSync(process.env.FAKE_READY, 'ready');
process.on('SIGTERM', () => {
  fs.writeFileSync(signalMarker, 'SIGTERM');
  process.exit(0);
});
const timer = setInterval(() => {
  if (fs.existsSync(trigger)) {
    clearInterval(timer);
    process.exit(0);
  }
}, 20);
setInterval(() => {}, 1000);
`,
    );
    const child = spawnFakeServer(script, {
      FAKE_TRIGGER: trigger,
      FAKE_SIGNAL: signalMarker,
      FAKE_READY: ready,
    });
    childPid = child.pid ?? null;
    childExit = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    await waitForFile(ready);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    fs.writeFileSync(path.join(home, 'token'), 'perf-owner-token\n');
    fs.writeFileSync(
      path.join(home, 'server.json'),
      JSON.stringify({
        app: 'hermit',
        pid: childPid,
        port,
        startedAt: new Date().toISOString(),
      }),
    );

    const stopped = await stopServerForHome(home, 3000);
    assert.equal(stopped, childPid);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/api/server/stop');
    assert.equal(requests[0].authorization, 'Bearer perf-owner-token');
    assert.deepEqual(JSON.parse(requests[0].body), { confirm: true });
    assert.equal(await childExit, 0);
    assert.equal(fs.existsSync(signalMarker), false, 'API path must not send a fallback signal');
    assert.equal(pidAlive(childPid), false);
  } finally {
    if (childPid && pidAlive(childPid)) forceKill(childPid);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopServerForHome falls back to SIGTERM only after verifying the Hermit process identity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-perf-fallback-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const ready = path.join(dir, 'ready');
  const signalMarker = path.join(dir, 'signal');
  let childPid: number | null = null;
  try {
    const script = writeHermitServerScript(
      dir,
      `import fs from 'node:fs';
fs.writeFileSync(process.env.FAKE_READY, 'ready');
process.on('SIGTERM', () => {
  fs.writeFileSync(process.env.FAKE_SIGNAL, 'SIGTERM');
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    );
    const child = spawnFakeServer(script, { FAKE_READY: ready, FAKE_SIGNAL: signalMarker });
    childPid = child.pid ?? null;
    await waitForFile(ready);
    fs.writeFileSync(
      path.join(home, 'server.json'),
      JSON.stringify({ app: 'hermit', pid: childPid, startedAt: new Date().toISOString() }),
    );

    const stopped = await stopServerForHome(home, 2000);
    assert.equal(stopped, childPid);
    assert.equal(fs.readFileSync(signalMarker, 'utf8'), 'SIGTERM');
    assert.equal(pidAlive(childPid), false);
  } finally {
    if (childPid && pidAlive(childPid)) forceKill(childPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopServerForHome refuses a non-Hermit process and a recycled/mismatched identity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-perf-refuse-'));
  const nonHermitHome = path.join(dir, 'home-non-hermit');
  const mismatchHome = path.join(dir, 'home-mismatch');
  fs.mkdirSync(nonHermitHome, { recursive: true });
  fs.mkdirSync(mismatchHome, { recursive: true });
  const ready = path.join(dir, 'ready');
  let nonHermitPid: number | null = null;
  let mismatchPid: number | null = null;
  try {
    const nonHermit = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    nonHermit.unref();
    nonHermitPid = nonHermit.pid ?? null;
    fs.writeFileSync(
      path.join(nonHermitHome, 'server.json'),
      JSON.stringify({ app: 'hermit', pid: nonHermitPid, startedAt: new Date().toISOString() }),
    );
    assert.equal(await stopServerForHome(nonHermitHome, 300), null);
    assert.equal(pidAlive(nonHermitPid), true, 'a live non-Hermit process must not be signalled');

    const script = writeHermitServerScript(
      dir,
      `import fs from 'node:fs';
fs.writeFileSync(process.env.FAKE_READY, 'ready');
setInterval(() => {}, 1000);
`,
    );
    const mismatch = spawnFakeServer(script, { FAKE_READY: ready });
    mismatchPid = mismatch.pid ?? null;
    await waitForFile(ready);
    fs.writeFileSync(
      path.join(mismatchHome, 'server.json'),
      JSON.stringify({
        app: 'hermit',
        pid: mismatchPid,
        startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      }),
    );
    assert.equal(await stopServerForHome(mismatchHome, 300), null);
    assert.equal(pidAlive(mismatchPid), true, 'a pid whose recorded start time does not match must not be signalled');
  } finally {
    if (nonHermitPid && pidAlive(nonHermitPid)) forceKill(nonHermitPid);
    if (mismatchPid && pidAlive(mismatchPid)) forceKill(mismatchPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
