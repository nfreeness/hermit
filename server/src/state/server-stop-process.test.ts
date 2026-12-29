import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-server-stop-process-'));
const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const OWNER_TOKEN = 'stop-proc-ltqnw-yjvke-vzvbc-7702';

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function childEnv(stateDir: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: OWNER_TOKEN,
    PORT: String(port),
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  return env;
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function waitExit(child: ChildProcess, timeoutMs = 30_000): Promise<ExitResult> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`child did not exit in ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      setTimeout(() => resolve({ code, signal, stderr }), 20);
    });
  });
}

async function waitHealthy(port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
        signal: AbortSignal.timeout(400),
      });
      if (response.ok) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

interface StartedServer {
  child: ChildProcess;
  port: number;
  exited: ReturnType<typeof waitExit>;
}

async function startServer(dir: string, port: number): Promise<StartedServer> {
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(dir, port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = waitExit(child, 60_000);
  const healthy = await waitHealthy(port);
  if (!healthy) {
    child.kill('SIGKILL');
    const result = await exited;
    assert.fail(`server did not become healthy: ${result.stderr}`);
  }
  return { child, port, exited };
}

async function stopWithSignal(server: StartedServer, signal: NodeJS.Signals): Promise<ExitResult> {
  server.child.kill(signal);
  return server.exited;
}

function readLines(file: string): Array<Record<string, any>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

function assertNoTokenInLogs(dir: string): void {
  const files = [...filesUnder(path.join(dir, 'logs')), path.join(dir, 'audit.log')].filter((file) => existsSync(file));
  assert.ok(files.length > 0, 'expected log files');
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(OWNER_TOKEN), false, `${file} leaked the owner token`);
  }
}

test('local owner API stops a real server, writes the marker and clears ownership on exit', {
  timeout: 60_000,
}, async () => {
  const dir = tempDir('api-stop');
  const port = await freePort();
  const server = await startServer(dir, port);
  try {
    const health = (await (
      await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      })
    ).json()) as Record<string, any>;
    assert.equal(health.app, 'hermit');
    assert.equal(typeof health.bootId, 'string');
    assert.ok((health.bootId as string).length > 0);
    assert.equal(health.activeTerminals, 0);
    assert.equal(health.activeRuns, 0);

    const meta = (await (
      await fetch(`http://127.0.0.1:${port}/api/meta`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      })
    ).json()) as Record<string, any>;
    assert.ok((meta.capabilities as string[]).includes('server_stop'));

    const instance = JSON.parse(readFileSync(path.join(dir, 'server.json'), 'utf8')) as Record<string, any>;
    assert.equal(instance.pid, server.child.pid);
    assert.equal(instance.bootId, health.bootId);
    assert.equal(typeof instance.processStart, 'string');

    const stopped = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(stopped.status, 200);
    const body = (await stopped.json()) as Record<string, unknown>;
    assert.deepEqual(body, {
      ok: true,
      stopping: true,
      pid: server.child.pid,
      bootId: health.bootId,
    });

    const result = await server.exited;
    assert.equal(result.code, 0, result.stderr);

    const markerFile = path.join(dir, 'server.stop.json');
    assert.equal(existsSync(markerFile), true);
    assert.equal(statSync(markerFile).mode & 0o777, 0o600);
    const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as Record<string, any>;
    assert.equal(marker.version, 1);
    assert.equal(marker.pid, server.child.pid);
    assert.equal(marker.bootId, health.bootId);
    assert.equal(marker.processStart, instance.processStart);
    assert.equal(marker.startedAt, instance.startedAt);
    assert.equal(marker.reason, 'api');
    assert.equal(Number.isNaN(Date.parse(marker.requestedAt)), false);

    assert.equal(existsSync(path.join(dir, 'server.json')), false);
    assert.equal(existsSync(path.join(dir, 'instance.lock')), false);
    assert.equal(existsSync(path.join(dir, 'logs', 'last-run.json')), false);

    const lines = readLines(path.join(dir, 'logs', 'server.jsonl'));
    const requested = lines.find((line) => line.msg === 'server_stop_requested');
    assert.ok(requested);
    assert.equal(requested.data?.reason, 'api');
    assert.equal(requested.data?.activeRuns, 0);
    const stoppedLine = lines.find((line) => line.msg === 'server_stopped');
    assert.ok(stoppedLine);
    assert.equal(stoppedLine.data?.reason, 'api');
    assert.equal(
      lines.some((line) => line.msg === 'boot_unclean'),
      false,
    );

    const auditLines = readLines(path.join(dir, 'audit.log'));
    assert.ok(auditLines.some((line) => line.event === 'server.stop_requested'));
    assertNoTokenInLogs(dir);
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
    await server.exited.catch(() => {});
  }
});

test('switch intent writes reason switch in the marker and logs without duplicating the request line', {
  timeout: 60_000,
}, async () => {
  const dir = tempDir('api-switch');
  const port = await freePort();
  const server = await startServer(dir, port);
  try {
    const stopped = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ intent: 'switch' }),
    });
    assert.equal(stopped.status, 200);
    const result = await server.exited;
    assert.equal(result.code, 0, result.stderr);

    const marker = JSON.parse(readFileSync(path.join(dir, 'server.stop.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(marker.reason, 'switch');
    assert.equal(marker.pid, server.child.pid);

    const lines = readLines(path.join(dir, 'logs', 'server.jsonl'));
    const requested = lines.filter((line) => line.msg === 'server_stop_requested');
    assert.equal(requested.length, 1, 'shutdown switch reuses the request log emitted by the route');
    assert.equal(requested[0]?.data?.reason, 'switch');
    assert.equal(requested[0]?.data?.intent, 'switch');
    const stoppedLine = lines.find((line) => line.msg === 'server_stopped');
    assert.equal(stoppedLine?.data?.reason, 'switch');
    const auditLines = readLines(path.join(dir, 'audit.log'));
    assert.ok(auditLines.some((line) => line.event === 'server.stop_requested' && line.intent === 'switch'));
    assertNoTokenInLogs(dir);
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
    await server.exited.catch(() => {});
  }
});

test('health and server.json report runtime identity from the runtime marker', {
  timeout: 60_000,
}, async () => {
  // Start a copy whose marker lives above server/src; the marker must win over
  // a conflicting inherited environment value.
  const dir = tempDir('runtime-identity');
  const port = await freePort();
  const buildDir = path.join(dir, 'runtime-build');
  mkdirSync(path.join(buildDir, 'server'), { recursive: true });
  // Copy server sources and dependencies into the synthetic layout so the
  // entry path has no symlink back to the repository.
  cpSync(path.join(serverRoot, 'src'), path.join(buildDir, 'server', 'src'), { recursive: true });
  cpSync(path.join(serverRoot, 'package.json'), path.join(buildDir, 'server', 'package.json'));
  symlinkSync(path.join(serverRoot, 'node_modules'), path.join(buildDir, 'server', 'node_modules'));
  mkdirSync(path.join(buildDir, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(buildDir, 'web', 'dist', 'index.html'), '<!doctype html><html></html>');
  writeFileSync(
    path.join(buildDir, '.hermit-runtime.json'),
    JSON.stringify({
      format: 1,
      buildKey: 'markerruntime01',
      builtAt: '2026-12-20T03:04:05.000Z',
      buildId: 'desktop@marker',
      platform: 'darwin',
      arch: 'arm64',
      launcher: 'node',
      nodeKey: 'nodekey-12345678',
      nodeVersion: 'v26.13.0',
    }),
  );
  const stateDir = path.join(dir, 'state');
  const env = childEnv(stateDir, port);
  env.HERMIT_BUILD_ID = 'env-build-fallback';
  env.HERMIT_RUNTIME_BUILD_KEY = 'envbuildkey123';
  env.HERMIT_RUNTIME_BUILT_AT = '2026-01-01T00:00:00.000Z';
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(buildDir, 'server', 'src', 'index.ts')], {
    cwd: path.join(buildDir, 'server'),
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = waitExit(child, 60_000);
  try {
    assert.equal(await waitHealthy(port), true, 'copied server should become healthy');
    const health = (await (
      await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      })
    ).json()) as Record<string, unknown>;
    assert.equal(health.runtimeBuildKey, 'markerruntime01');
    assert.equal(health.runtimeBuiltAt, '2026-12-20T03:04:05.000Z');
    assert.equal(health.buildId, 'desktop@marker');
    assert.equal(health.runtimePlatform, 'darwin');
    assert.equal(health.runtimeArch, 'arm64');
    assert.equal(health.runtimeLauncher, 'node');
    // Additive identity fields leave the capability protocol untouched.
    assert.equal('runtimeNodeKey' in health, false);
    const instance = JSON.parse(readFileSync(path.join(stateDir, 'server.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(instance.runtimeBuildKey, 'markerruntime01');
    assert.equal(instance.runtimeBuiltAt, '2026-12-20T03:04:05.000Z');
    assert.equal(instance.buildId, 'desktop@marker');
    assert.equal(instance.runtimePlatform, 'darwin');
    assert.equal(instance.runtimeArch, 'arm64');
    assert.equal(instance.runtimeLauncher, 'node');
    const lines = readLines(path.join(stateDir, 'logs', 'server.jsonl'));
    const started = lines.find((line) => line.msg === 'server_started');
    assert.equal(started?.data?.runtimeBuildKey, 'markerruntime01');
    assert.equal(started?.data?.buildId, 'desktop@marker');
    assert.equal(started?.data?.runtimePlatform, 'darwin');
    assert.equal(started?.data?.runtimeArch, 'arm64');
    assert.equal(started?.data?.runtimeLauncher, 'node');
    assert.equal('runtimeNodeKey' in (started?.data ?? {}), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
  }
});

test('a new boot clears the old stop marker and SIGTERM writes reason SIGTERM', {
  timeout: 90_000,
}, async () => {
  const dir = tempDir('signal-stop');
  const port = await freePort();
  const markerFile = path.join(dir, 'server.stop.json');
  const first = await startServer(dir, port);
  const firstExit = await stopWithSignal(first, 'SIGTERM');
  assert.equal(firstExit.code, 0, firstExit.stderr);
  assert.equal(existsSync(markerFile), true);
  const firstMarker = JSON.parse(readFileSync(markerFile, 'utf8')) as Record<string, any>;
  assert.equal(firstMarker.reason, 'SIGTERM');

  let second: StartedServer | null = null;
  try {
    second = await startServer(dir, port);
    assert.equal(existsSync(markerFile), false, 'a clean boot removes the previous stop marker');
    const secondExit = await stopWithSignal(second, 'SIGTERM');
    assert.equal(secondExit.code, 0, secondExit.stderr);
    const marker = JSON.parse(readFileSync(markerFile, 'utf8')) as Record<string, any>;
    assert.equal(marker.reason, 'SIGTERM');
    assert.notEqual(marker.pid, firstMarker.pid);

    const lines = readLines(path.join(dir, 'logs', 'server.jsonl'));
    const requested = lines.filter((line) => line.msg === 'server_stop_requested');
    assert.ok(requested.some((line) => line.data?.reason === 'SIGTERM'));
    assertNoTokenInLogs(dir);
  } finally {
    if (second && second.child.exitCode === null && second.child.signalCode === null) {
      second.child.kill('SIGKILL');
      await second.exited.catch(() => {});
    }
  }
});

test('SIGKILL leaves no stop marker and a later start stays clean', {
  timeout: 90_000,
}, async () => {
  const dir = tempDir('kill9');
  const port = await freePort();
  const server = await startServer(dir, port);
  const result = await stopWithSignal(server, 'SIGKILL');
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(existsSync(path.join(dir, 'server.stop.json')), false);

  let next: StartedServer | null = null;
  try {
    next = await startServer(dir, port);
    assert.equal(existsSync(path.join(dir, 'server.stop.json')), false);
    next.child.kill('SIGTERM');
    const clean = await next.exited;
    assert.equal(clean.code, 0, clean.stderr);
  } finally {
    if (next && next.child.exitCode === null && next.child.signalCode === null) {
      next.child.kill('SIGKILL');
      await next.exited.catch(() => {});
    }
  }
});
