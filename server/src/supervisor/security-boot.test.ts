import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http, { createServer } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';

const serverRoot = path.resolve(import.meta.dirname, '../..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const tempRoot = fs.mkdtempSync('/tmp/hermit-sec-boot-');
const TOKEN = 'unit-kmepw-fxejd-zqyvb';

test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

function writeLegacy(stateDir: string): void {
  const write = (name: string, value: unknown): void => {
    const file = path.join(stateDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  write('queue.json', { queues: [] });
  write('runs.json', { runs: [] });
  write('processes.json', { processes: [] });
  write('task-inventory/s1.json', { tasks: [], updatedAt: '2026-01-01T00:00:00Z' });
}

function writeFakeTailscale(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  // A shell script keeps the probe close to its spawn call: a Node CLI adds
  // hundreds of ms of startup under parallel load, which eats into the probe's
  // 2000ms execFile timeout. The delay stays far below that budget, and the
  // `*_done` marker is written only after the command printed its output so
  // tests can tell a completed probe from one killed by the timeout (which
  // still reports `result: 'ok'`).
  const bin = path.join(dir, 'fake-tailscale');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
cmd="$1"
log="$HERMIT_TEST_TAILSCALE_LOG"
if [ -n "$log" ]; then
  printf '%s\\n' "$cmd" >> "$log"
fi
if [ "$cmd" = "status" ]; then
  delay="$HERMIT_TEST_TAILSCALE_DELAY_MS"
  if [ -n "$delay" ] && [ "$delay" -gt 0 ] 2>/dev/null; then
    sleep "$((delay / 1000)).$((delay % 1000))"
  fi
  printf '%s\\n' '{"BackendState":"Running","Self":{"DNSName":"node.example.","TailscaleIPs":["100.64.0.9"],"Online":true},"Peer":{}}'
  if [ -n "$log" ]; then
    printf '%s\\n' 'status_done' >> "$log"
  fi
else
  printf '%s\\n' '{"Web":{},"AllowFunnel":{}}'
  if [ -n "$log" ]; then
    printf '%s\\n' 'serve_done' >> "$log"
  fi
fi
`,
  );
  fs.chmodSync(bin, 0o755);
  return bin;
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

function childEnv(stateDir: string, port: number, fakeBin: string, marker: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: stateDir,
    HERMIT_TOKEN: TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_SUPERVISOR: '1',
    HERMIT_RUNNER_STORAGE: '1',
    HERMIT_TAILSCALE_BIN: fakeBin,
    HERMIT_TEST_TAILSCALE_LOG: marker,
    // Well below probe.ts's 2000ms execFile timeout even when four copies of
    // this test run in parallel and process startup is slow.
    HERMIT_TEST_TAILSCALE_DELAY_MS: '100',
    CLAUDE_CONFIG_DIR: path.join(stateDir, 'claude'),
    CODEX_HOME: path.join(stateDir, 'codex'),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.HERMIT_LOG_LEVEL;
  delete env.HERMIT_PROTOCOL_V2;
  return env;
}

interface Spawned {
  child: ChildProcess;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnSupervisor(stateDir: string, port: number, fakeBin: string, marker: string): Spawned {
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env: childEnv(stateDir, port, fakeBin, marker),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stdout?.on('data', () => undefined);
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  exited.catch(() => undefined);
  return { child, stderr: () => err, exited };
}

async function cleanupSpawned(spawned: Spawned, stateDir: string): Promise<void> {
  if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
    spawned.child.kill('SIGTERM');
    let timer: NodeJS.Timeout | null = null;
    const exited = await Promise.race([
      spawned.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited) spawned.child.kill('SIGKILL');
  }
  const supervisorFile = path.join(stateDir, 'runtime', 'supervisor.json');
  if (fs.existsSync(supervisorFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(supervisorFile, 'utf8')) as { api?: { pid?: number } | null };
      const apiPid = state.api?.pid;
      if (typeof apiPid === 'number' && apiPid > 0) {
        try {
          process.kill(apiPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

async function waitForPort(port: number, spawned: Spawned, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawned.child.exitCode !== null || spawned.child.signalCode !== null) {
      throw new Error(`supervisor exited before listening: ${spawned.stderr()}`);
    }
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`supervisor did not listen within ${timeoutMs}ms: ${spawned.stderr()}`);
}

function readProbeLog(marker: string): string[] {
  if (!fs.existsSync(marker)) return [];
  return fs
    .readFileSync(marker, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

interface LogEvent {
  ts?: string;
  msg?: string;
  data?: Record<string, unknown>;
}

function supervisorEvents(stateDir: string): LogEvent[] {
  const logsDir = path.join(stateDir, 'logs');
  if (!fs.existsSync(logsDir)) return [];
  const name = fs.readdirSync(logsDir).find((entry) => entry.startsWith('supervisor-'));
  if (!name) return [];
  try {
    return fs
      .readFileSync(path.join(logsDir, name), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEvent);
  } catch {
    return [];
  }
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function rawRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Poll until the API has applied the security snapshot delivered over IPC:
 * the Supervisor publishes it asynchronously, so a request issued right after
 * the refresh event can still hit the fail-closed state.
 */
async function waitForHealth(
  port: number,
  headers: Record<string, string>,
  timeoutMs = 5_000,
): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, body: '' };
  while (Date.now() < deadline) {
    last = await rawRequest(port, 'GET', '/api/health', headers);
    if (last.status === 200) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
}

test('Supervisor completes the startup security refresh before serving tailnet owners and forwards origin rejections', {
  timeout: 90_000,
}, async () => {
  const stateDir = path.join(tempRoot, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  writeLegacy(stateDir);
  const fakeBin = writeFakeTailscale(path.join(tempRoot, 'bin'));
  const marker = path.join(tempRoot, 'probe.log');
  const port = await freePort();
  const spawned = spawnSupervisor(stateDir, port, fakeBin, marker);
  const diagnostics = (): string =>
    `marker=${JSON.stringify(readProbeLog(marker))} events=${JSON.stringify(supervisorEvents(stateDir))} stderr=${spawned.stderr()}`;
  try {
    const listenAt = await waitForPort(port, spawned, 40_000);
    // `api_started` is logged before the Supervisor starts the first security
    // refresh and before the public port opens. The bounded wait for a slow
    // probe is covered deterministically in security/state.test.ts; keeping a
    // slow probe here would race the probe's 2000ms execFile timeout.
    const apiStartedLogged = await waitFor(
      () => supervisorEvents(stateDir).some((entry) => entry.msg === 'api_started'),
      5_000,
    );
    assert.equal(apiStartedLogged, true, diagnostics());
    const apiStartedAt = Date.parse(supervisorEvents(stateDir).find((entry) => entry.msg === 'api_started')?.ts ?? '');
    assert.ok(Number.isFinite(apiStartedAt), 'api_started event must carry a timestamp');
    assert.ok(
      listenAt >= apiStartedAt,
      `public port opened before api_started (listenAt=${listenAt}, apiStartedAt=${apiStartedAt})`,
    );

    const ready = await waitFor(() => {
      try {
        const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'runtime', 'supervisor.json'), 'utf8')) as {
          api?: { state?: string } | null;
        };
        return state.api?.state === 'ready';
      } catch {
        return false;
      }
    }, 30_000);
    assert.equal(ready, true, diagnostics());

    // The fake CLI writes `status_done` only after printing its JSON. A probe
    // killed by execFile's 2000ms timeout never writes it, even though
    // `security_state_refreshed` still logs `result: 'ok'` with empty origins.
    const probeCompleted = await waitFor(() => readProbeLog(marker).includes('status_done'), 8_000);
    assert.ok(probeCompleted, `startup probe did not complete: ${diagnostics()}`);
    const startupRefreshed = await waitFor(
      () =>
        supervisorEvents(stateDir).some(
          (entry) =>
            entry.msg === 'security_state_refreshed' && entry.data?.reason === 'startup' && entry.data?.result === 'ok',
        ),
      15_000,
    );
    assert.equal(startupRefreshed, true, diagnostics());

    const magicDns = await waitForHealth(port, {
      host: 'node.example',
      origin: 'https://node.example',
      authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(magicDns.status, 200, `${magicDns.body} ${diagnostics()}`);
    const tailnetAddress = await waitForHealth(port, {
      host: `100.64.0.9:${port}`,
      origin: `http://100.64.0.9:${port}`,
      authorization: `Bearer ${TOKEN}`,
    });
    assert.equal(tailnetAddress.status, 200, `${tailnetAddress.body} ${diagnostics()}`);

    const originRejected = (): LogEvent[] =>
      supervisorEvents(stateDir).filter(
        (entry) => entry.msg === 'security_state_refreshed' && entry.data?.reason === 'origin_rejected',
      );
    assert.equal(originRejected().length, 0);

    const rejectedHeaders = {
      host: `127.0.0.1:${port}`,
      origin: 'https://evil.example',
      authorization: `Bearer ${TOKEN}`,
    };
    const started = Date.now();
    const rejected = await rawRequest(port, 'GET', '/api/meta', rejectedHeaders);
    const latency = Date.now() - started;
    assert.equal(rejected.status, 403, rejected.body);
    assert.ok(latency < 1000, `origin rejection waited for the probe (${latency}ms)`);
    for (let index = 0; index < 3; index += 1) {
      const again = await rawRequest(port, 'GET', '/api/meta', rejectedHeaders);
      assert.equal(again.status, 403, again.body);
    }

    const refreshed = await waitFor(() => originRejected().length > 0, 8_000);
    assert.equal(refreshed, true, diagnostics());
    const forcedProbeCompleted = await waitFor(
      () => readProbeLog(marker).filter((cmd) => cmd === 'status_done').length >= 2,
      5_000,
    );
    assert.ok(forcedProbeCompleted, `forced probe did not complete: ${diagnostics()}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(originRejected().length, 1, 'one forced refresh per 5s debounce window');
    const statusProbeCount = readProbeLog(marker).filter((cmd) => cmd === 'status').length;
    assert.equal(statusProbeCount, 2, 'startup probe plus exactly one forced re-probe');
  } finally {
    await cleanupSpawned(spawned, stateDir);
  }
});
