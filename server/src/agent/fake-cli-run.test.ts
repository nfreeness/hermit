import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

/**
 * Real isolated server + fake Claude CLI (no model quota) for the detached
 * server lifecycle: a long open turn keeps `activeRuns` at one across client
 * disconnects, explicit stop asks for confirmation while busy, and the turn
 * settles through the CLI's own interrupt path.
 */

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-fake-cli-run-'));
const serverRoot = path.resolve(import.meta.dirname, '../..');
const repoRoot = path.resolve(serverRoot, '..');
const serverEntry = path.join(serverRoot, 'src', 'index.ts');
const fakeCli = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');
const OWNER_TOKEN = 'fake-cli-owner-token-123456789';
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | Promise<T | undefined>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${String(last)}` : ''}`);
}

interface Stack {
  dir: string;
  projectDir: string;
  fakeDir: string;
  port: number;
  child: ChildProcess;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
}

async function startServer(name: string): Promise<Stack> {
  const dir = tempDir(name);
  const projectDir = tempDir(`${name}-project`);
  mkdirSync(projectDir, { recursive: true });
  const claudeDir = path.join(dir, 'claude');
  const fakeDir = path.join(claudeDir, 'fake-claude');
  mkdirSync(fakeDir, { recursive: true });
  writeFileSync(
    path.join(claudeDir, 'fake-claude.json'),
    JSON.stringify({ mode: 'long', label: 'lifecycle', sessionId: SESSION_ID }),
  );
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMIT_STATE_DIR: dir,
    HERMIT_DATA_DIR: dir,
    HERMIT_TOKEN: OWNER_TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    HERMIT_OWNER: 'cli',
    HERMIT_TERMINAL_DISABLED: '1',
    HERMIT_LOG_LEVEL: 'info',
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: path.join(dir, 'codex'),
    CLAUDE_BIN: fakeCli,
  };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
    cwd: serverRoot,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve) => {
    child.once('exit', (code, signal) => setTimeout(() => resolve({ code, signal, stderr }), 20));
  });
  await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
        signal: AbortSignal.timeout(400),
      });
      return response.ok;
    },
    'server health',
    20_000,
  );
  return { dir, projectDir, fakeDir, port, child, exited };
}

async function api(stack: Stack, pathname: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`http://127.0.0.1:${stack.port}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${OWNER_TOKEN}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
}

async function health(stack: Stack): Promise<Record<string, any>> {
  const response = await api(stack, '/api/health');
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, any>;
}

async function connectWs(stack: Stack): Promise<WebSocket> {
  const ticketResponse = await api(stack, '/api/ws-ticket', { method: 'POST', body: '{}' });
  assert.equal(ticketResponse.status, 200);
  const { ticket } = (await ticketResponse.json()) as { ticket: string };
  const ws = new WebSocket(`ws://127.0.0.1:${stack.port}/ws?ticket=${encodeURIComponent(ticket)}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return ws;
}

function readEvents(fakeDir: string): Array<Record<string, any>> {
  const file = path.join(fakeDir, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function runMarkers(fakeDir: string): string[] {
  const dir = path.join(fakeDir, 'running');
  return existsSync(dir) ? readdirSync(dir) : [];
}

test('fake long run keeps activeRuns, requires confirm to stop, and survives client disconnect', {
  timeout: 90_000,
}, async () => {
  const stack = await startServer('long-run');
  try {
    const registered = await api(stack, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({ path: stack.projectDir }),
    });
    assert.equal(registered.status, 200);

    const meta = (await (await api(stack, '/api/meta')).json()) as Record<string, any>;
    assert.ok((meta.capabilities as string[]).includes('server_stop'));
    assert.equal((await health(stack)).activeRuns, 0);
    // The layout cache that authorizes run cwd is rebuilt asynchronously after
    // the config write; read the project list once and let it settle before
    // handing over the first run.
    await waitFor(async () => {
      const response = await api(stack, '/api/projects');
      const list = (await response.json()) as unknown;
      return JSON.stringify(list).includes(stack.projectDir) ? true : undefined;
    }, 'registered project listed');
    await sleep(500);

    const ws = await connectWs(stack);
    ws.on('message', (chunk) => {
      const frame = JSON.parse(String(chunk)) as Record<string, unknown>;
      if (frame.type === 'error') console.error('ws error frame', frame);
    });
    ws.send(
      JSON.stringify({
        type: 'run',
        runId: 'fake-long-run',
        sessionId: null,
        cwd: stack.projectDir,
        text: 'start a long task',
        permissionMode: 'default',
        backend: 'claude-code',
      }),
    );

    const busyHealth = await waitFor(async () => {
      const value = await health(stack);
      return value.activeRuns === 1 ? value : undefined;
    }, 'activeRuns === 1');
    assert.equal(busyHealth.activeTasks, 0);
    assert.equal(busyHealth.activeTerminals, 0);
    assert.equal(busyHealth.app, 'hermit');

    await waitFor(
      () => (readEvents(stack.fakeDir).some((event) => event.event === 'init') ? true : undefined),
      'fake init',
    );
    assert.equal(runMarkers(stack.fakeDir).length, 1, 'fake CLI stays alive during the open turn');

    const transcript = path.join(
      stack.dir,
      'claude',
      'projects',
      realpathSync(stack.projectDir).replace(/[^A-Za-z0-9]/g, '-'),
      `${SESSION_ID}.jsonl`,
    );
    await waitFor(() => (existsSync(transcript) ? true : undefined), 'fake transcript');
    const detail = await waitFor(async () => {
      const response = await api(stack, `/api/sessions/${SESSION_ID}`);
      return response.status === 200 ? response : undefined;
    }, 'session readable while running');
    assert.equal(detail.status, 200);

    const refused = await api(stack, '/api/server/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(refused.status, 409);
    const refusedBody = (await refused.json()) as Record<string, any>;
    assert.equal(refusedBody.code, 'server_busy');
    assert.equal(refusedBody.activeRuns, 1);
    assert.equal(refusedBody.activeTasks, 0);
    assert.equal(refusedBody.activeTerminals, 0);
    assert.equal((await health(stack)).activeRuns, 1, 'busy stop does not interrupt the run');

    // The shell closes its socket; the detached server and the run keep going.
    ws.close();
    await sleep(300);
    assert.equal((await health(stack)).activeRuns, 1);
    assert.equal(runMarkers(stack.fakeDir).length, 1);

    // A new client reconnects and interrupts the turn through the CLI protocol.
    const ws2 = await connectWs(stack);
    ws2.send(JSON.stringify({ type: 'abort', runId: 'fake-long-run', hard: false }));
    const resultMarker = await waitFor(() => {
      const file = path.join(stack.fakeDir, `result-${SESSION_ID}.json`);
      return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>) : undefined;
    }, 'fake result marker');
    assert.ok(resultMarker, 'fake result marker exists');
    assert.equal(resultMarker.sessionId, SESSION_ID);
    assert.equal(resultMarker.reason, 'interrupt');
    await waitFor(async () => {
      const value = await health(stack);
      return value.activeRuns === 0 ? value : undefined;
    }, 'activeRuns back to 0');
    ws2.close();

    const lines = readFileSync(path.join(stack.dir, 'logs', 'server.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>);
    const rejected = lines.find((line) => line.msg === 'server_stop_rejected');
    assert.ok(rejected, 'busy rejection is logged');
    assert.equal(rejected.data?.reason, 'busy');
    assert.equal(rejected.data?.activeRuns, 1);

    const accepted = await api(stack, '/api/server/stop', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(accepted.status, 200);
    const acceptedBody = (await accepted.json()) as Record<string, any>;
    assert.equal(acceptedBody.ok, true);
    assert.equal(acceptedBody.stopping, true);

    const exit = await stack.exited;
    assert.equal(exit.code, 0, exit.stderr);
    await waitFor(() => (runMarkers(stack.fakeDir).length === 0 ? true : undefined), 'fake CLI reaped on stop');
    const marker = JSON.parse(readFileSync(path.join(stack.dir, 'server.stop.json'), 'utf8')) as Record<string, any>;
    assert.equal(marker.reason, 'api');
    assert.equal(marker.pid, stack.child.pid);

    const audit = readFileSync(path.join(stack.dir, 'audit.log'), 'utf8');
    assert.ok(audit.includes('server.stop_requested'));
    assert.ok(audit.includes('server.stop_rejected'));
    assert.equal(audit.includes(OWNER_TOKEN), false);
    assert.equal(readFileSync(path.join(stack.dir, 'logs', 'server.jsonl'), 'utf8').includes(OWNER_TOKEN), false);
  } finally {
    if (stack.child.exitCode === null && stack.child.signalCode === null) {
      stack.child.kill('SIGKILL');
      await stack.exited.catch(() => {});
    }
  }
});
