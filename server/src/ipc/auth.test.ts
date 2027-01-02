import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { Logger } from '../logging/logger.js';
import {
  IPC_HANDSHAKE_TIMEOUT_MS,
  computeHelloProof,
  ensureIpcKey,
  ipcKeyRelativePath,
  newHandshakeNonce,
  parseHello,
  readIpcKey,
  removeIpcKey,
  verifyHello,
  verifyHelloProof,
  type IpcHello,
  type IpcRole,
} from './auth.js';
import { IpcClient } from './client.js';
import { ipcKeyFilePath } from './paths.js';
import { encodeFrame, FrameDecoder } from './protocol.js';
import { IpcServer } from './server.js';

const dirs: string[] = [];

function tempStateDir(): string {
  const dir = fs.mkdtempSync('/tmp/hipc-auth-');
  dirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeLog(): {
  log: Pick<Logger, 'warn' | 'info'>;
  events: Array<{ level: 'info' | 'warn'; message: string; data?: Record<string, unknown> }>;
} {
  const events: Array<{ level: 'info' | 'warn'; message: string; data?: Record<string, unknown> }> = [];
  const log: Pick<Logger, 'warn' | 'info'> = {
    info(message, data) {
      events.push({ level: 'info', message, ...(data ? { data: data as Record<string, unknown> } : {}) });
    },
    warn(message, data) {
      events.push({ level: 'warn', message, ...(data ? { data: data as Record<string, unknown> } : {}) });
    },
  };
  return { log, events };
}

function validHello(overrides: Partial<IpcHello> = {}): IpcHello {
  return {
    type: 'hello',
    role: 'api',
    bootId: 'api-boot-1',
    supervisorBootId: 'sup-boot-1',
    pid: process.pid,
    proof: '0'.repeat(64),
    apiSocketPath: 'run/api-api-boot-1.sock',
    ...overrides,
  };
}

test('ensureIpcKey creates a 0600 key under runtime/ipc and reads it back', async () => {
  const stateDir = tempStateDir();
  const key = await ensureIpcKey(stateDir, 'sup-boot-1');
  assert.equal(key.length, 32);
  const file = ipcKeyFilePath(stateDir, 'sup-boot-1');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal((await readIpcKey(stateDir, 'sup-boot-1')).equals(key), true);
  const again = await ensureIpcKey(stateDir, 'sup-boot-1');
  assert.equal(again.equals(key), true);
  assert.equal(ipcKeyRelativePath('sup-boot-1'), 'runtime/ipc/sup-boot-1.key');
  await removeIpcKey(stateDir, 'sup-boot-1');
  assert.equal(fs.existsSync(file), false);
});

test('ensureIpcKey rejects malformed existing key files and invalid boot ids', async () => {
  const stateDir = tempStateDir();
  fs.mkdirSync(path.join(stateDir, 'runtime', 'ipc'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(ipcKeyFilePath(stateDir, 'bad'), 'not-a-key\n', { mode: 0o600 });
  await assert.rejects(
    ensureIpcKey(stateDir, 'bad'),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_key_invalid',
  );
  await assert.rejects(
    ensureIpcKey(stateDir, '../evil'),
    (error: NodeJS.ErrnoException) => error.code === 'ipc_invalid_id',
  );
  await assert.rejects(readIpcKey(stateDir, 'missing'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('HMAC proof binds role, both boot ids and the nonce in constant-time comparison', async () => {
  const stateDir = tempStateDir();
  const key = await ensureIpcKey(stateDir, 'sup-boot-1');
  const nonce = newHandshakeNonce();
  assert.match(nonce, /^[0-9a-f]{64}$/);
  const proof = computeHelloProof(key, {
    role: 'api',
    supervisorBootId: 'sup-boot-1',
    clientBootId: 'api-boot-1',
    nonce,
  });
  const hello = validHello({ proof });
  assert.equal(verifyHelloProof(key, hello, nonce), true);
  assert.equal(verifyHelloProof(key, { ...hello, role: 'runner' }, nonce), false);
  assert.equal(verifyHelloProof(key, { ...hello, bootId: 'api-boot-2' }, nonce), false);
  assert.equal(verifyHelloProof(key, { ...hello, supervisorBootId: 'other-sup' }, nonce), false);
  assert.equal(verifyHelloProof(key, hello, newHandshakeNonce()), false);
  assert.equal(verifyHelloProof(key, { ...hello, proof: 'zz' }, nonce), false);
  assert.equal(verifyHelloProof(Buffer.alloc(32, 1), hello, nonce), false);
});

test('verifyHello reports stable failure reasons and validates optional fields', async () => {
  const stateDir = tempStateDir();
  const key = await ensureIpcKey(stateDir, 'sup-boot-1');
  const nonce = newHandshakeNonce();
  const base = validHello({
    proof: computeHelloProof(key, {
      role: 'api',
      supervisorBootId: 'sup-boot-1',
      clientBootId: 'api-boot-1',
      nonce,
    }),
  });
  const opts = { key, supervisorBootId: 'sup-boot-1', nonce, allowedRoles: ['api'] as const };
  assert.equal(verifyHello(base, opts).ok, true);
  assert.deepEqual(verifyHello(null, opts), { ok: false, reason: 'bad_hello' });
  assert.deepEqual(verifyHello({ type: 'hello', role: 'supervisor' }, opts), { ok: false, reason: 'bad_role' });
  assert.deepEqual(
    verifyHello(
      { ...base, role: 'runner', generation: 1, capabilities: [], socketPath: 'run/runner-1-abcdef12.sock' },
      opts,
    ),
    { ok: false, reason: 'bad_role' },
  );
  assert.deepEqual(verifyHello({ ...base, supervisorBootId: 'other' }, opts), { ok: false, reason: 'bad_boot' });
  assert.deepEqual(verifyHello({ ...base, proof: 'a'.repeat(64) }, opts), { ok: false, reason: 'bad_proof' });
  assert.equal(parseHello({ ...base, capabilities: ['a', 1] }), null);
  assert.equal(parseHello({ ...base, pid: 0 }), null);
  assert.deepEqual(verifyHello(base, { ...opts, validate: () => ({ ok: false, reason: 'bad_pid' }) }), {
    ok: false,
    reason: 'bad_pid',
  });
  const parsed = parseHello({ ...base, processStart: 'start', buildKey: 'bk', protocolEpoch: 2, capabilities: ['x'] });
  assert.equal(parsed?.processStart, 'start');
  assert.equal(parsed?.buildKey, 'bk');
  assert.equal(parsed?.protocolEpoch, 2);
  assert.deepEqual(parsed?.capabilities, ['x']);
});

test('IpcServer and IpcClient complete the challenge-response and exchange framed messages', async () => {
  const stateDir = tempStateDir();
  const { log, events } = fakeLog();
  const server = await IpcServer.start({
    stateDir,
    bootId: 'sup-boot-1',
    log,
    allowedRoles: ['api'],
  });
  const clients: IpcClient[] = [];
  try {
    const client = await IpcClient.connect({
      stateDir,
      supervisorBootId: 'sup-boot-1',
      role: 'api',
      bootId: 'api-boot-1',
      pid: process.pid,
      socketPath: server.recordedPath,
      apiSocketPath: 'run/api-api-boot-1.sock',
    });
    clients.push(client);
    const session = await server.waitForClient(2000);
    assert.equal(session.hello.role, 'api');
    assert.equal(session.hello.bootId, 'api-boot-1');
    assert.equal(session.hello.apiSocketPath, 'run/api-api-boot-1.sock');

    const receivedByClient: unknown[] = [];
    client.onMessage((message) => receivedByClient.push(message));
    const receivedByServer: unknown[] = [];
    session.connection.onMessage((message) => receivedByServer.push(message));
    client.send({ type: 'request', id: 'req-1', method: 'ping' });
    session.connection.send({ type: 'response', id: 'req-1', ok: true });
    const deadline = Date.now() + 2000;
    while ((receivedByServer.length === 0 || receivedByClient.length === 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(receivedByServer, [{ type: 'request', id: 'req-1', method: 'ping' }]);
    assert.deepEqual(receivedByClient, [{ type: 'response', id: 'req-1', ok: true }]);
    assert.equal(
      events.some((event) => event.message === 'ipc_handshake_rejected'),
      false,
    );
  } finally {
    for (const client of clients) client.destroy();
    await server.close();
  }
});

test('wrong role, wrong key and bad pid are rejected with ipc_handshake_rejected', async () => {
  const stateDir = tempStateDir();
  const { log, events } = fakeLog();
  const server = await IpcServer.start({
    stateDir,
    bootId: 'sup-boot-2',
    log,
    allowedRoles: ['api'],
    validateHello: (hello) => (hello.pid === process.pid ? { ok: true } : { ok: false, reason: 'bad_pid' as const }),
  });
  try {
    await assert.rejects(
      IpcClient.connect({
        stateDir,
        supervisorBootId: 'sup-boot-2',
        role: 'runner' as IpcRole,
        bootId: 'runner-boot-1',
        pid: process.pid,
        socketPath: server.recordedPath,
        generation: 1,
        capabilities: [],
        runnerSocketPath: 'run/runner-1-abcdef12.sock',
      }),
      (error: NodeJS.ErrnoException & { reason?: string }) =>
        error.code === 'ipc_handshake_rejected' && error.reason === 'bad_role',
    );
    await assert.rejects(
      IpcClient.connect({
        stateDir,
        supervisorBootId: 'sup-boot-2',
        role: 'api',
        bootId: 'api-boot-2',
        pid: process.pid + 1,
        socketPath: server.recordedPath,
      }),
      (error: NodeJS.ErrnoException & { reason?: string }) =>
        error.code === 'ipc_handshake_rejected' && error.reason === 'bad_pid',
    );
    const realKey = await readIpcKey(stateDir, 'sup-boot-2');
    const wrongKey = Buffer.from(realKey);
    wrongKey[0] = (wrongKey[0] ?? 0) ^ 0xff;
    const badProofRejection = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = net.connect(server.actualPath);
      const decoder = new FrameDecoder();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('bad proof handshake timed out'));
      }, 3000);
      socket.on('error', reject);
      socket.on('data', (chunk: Buffer) => {
        for (const message of decoder.push(chunk)) {
          const record = message as Record<string, unknown>;
          if (record.type === 'challenge') {
            const nonce = String(record.nonce);
            socket.write(
              encodeFrame({
                type: 'hello',
                role: 'api',
                bootId: 'api-boot-3',
                supervisorBootId: 'sup-boot-2',
                pid: process.pid,
                proof: computeHelloProof(wrongKey, {
                  role: 'api',
                  supervisorBootId: 'sup-boot-2',
                  clientBootId: 'api-boot-3',
                  nonce,
                }),
              }),
            );
          } else if (record.type === 'hello_rejected') {
            clearTimeout(timer);
            socket.destroy();
            resolve(record);
          }
        }
      });
    });
    assert.equal(badProofRejection.reason, 'bad_proof');
    const rejectedReasons = events
      .filter((event) => event.message === 'ipc_handshake_rejected')
      .map((event) => event.data?.reason);
    assert.deepEqual(rejectedReasons, ['bad_role', 'bad_pid', 'bad_proof']);
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(realKey.toString('hex')), false);
    assert.equal(serialized.includes('"proof"'), false);
  } finally {
    await server.close();
  }
});

test('handshake timeout rejects a silent client with a logged reason', async () => {
  const stateDir = tempStateDir();
  const { log, events } = fakeLog();
  const server = await IpcServer.start({
    stateDir,
    bootId: 'sup-boot-3',
    log,
    allowedRoles: ['api'],
    handshakeTimeoutMs: 80,
  });
  try {
    const socket = net.connect(server.actualPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.resume();
    await new Promise<void>((resolve) => socket.once('close', () => resolve()));
    const rejected = events.find((event) => event.message === 'ipc_handshake_rejected');
    assert.equal(rejected?.data?.reason, 'timeout');
    assert.equal(rejected?.data?.result, 'rejected');
    assert.ok(IPC_HANDSHAKE_TIMEOUT_MS >= 1000);
  } finally {
    await server.close();
  }
});

test('runner hello requires positive generation, capabilities and non-empty socketPath', async () => {
  const stateDir = tempStateDir();
  const key = await ensureIpcKey(stateDir, 'sup-boot-1');
  const nonce = newHandshakeNonce();
  const proof = computeHelloProof(key, {
    role: 'runner',
    supervisorBootId: 'sup-boot-1',
    clientBootId: 'runner-boot-1',
    nonce,
  });
  const runnerHello: IpcHello = {
    type: 'hello',
    role: 'runner',
    bootId: 'runner-boot-1',
    supervisorBootId: 'sup-boot-1',
    pid: process.pid,
    proof,
    generation: 1,
    capabilities: [],
    socketPath: 'run/runner-1-abcdef12.sock',
  };
  const opts = { key, supervisorBootId: 'sup-boot-1', nonce, allowedRoles: ['api', 'runner'] as const };
  assert.equal(parseHello(runnerHello)?.socketPath, 'run/runner-1-abcdef12.sock');
  assert.deepEqual(verifyHello(runnerHello, opts).ok, true);
  for (const malformed of [
    { ...runnerHello, generation: undefined },
    { ...runnerHello, generation: 0 },
    { ...runnerHello, generation: -1 },
    { ...runnerHello, generation: 1.5 },
    { ...runnerHello, capabilities: undefined },
    { ...runnerHello, socketPath: undefined },
    { ...runnerHello, socketPath: '' },
  ]) {
    assert.equal(parseHello(malformed), null);
    assert.deepEqual(verifyHello(malformed, opts), { ok: false, reason: 'bad_hello' });
  }
  // A bind-first runner never reports readiness via a second frame; a
  // malformed hello is rejected and logged as ipc_handshake_rejected.
  const { log, events } = fakeLog();
  const server = await IpcServer.start({
    stateDir,
    bootId: 'sup-boot-1',
    log,
    allowedRoles: ['api', 'runner'],
  });
  try {
    await assert.rejects(
      IpcClient.connect({
        stateDir,
        supervisorBootId: 'sup-boot-1',
        role: 'runner',
        bootId: 'runner-boot-2',
        pid: process.pid,
        socketPath: server.recordedPath,
        generation: 1,
        capabilities: [],
        // Missing runnerSocketPath => hello omits socketPath.
      }),
      (error: NodeJS.ErrnoException & { reason?: string }) =>
        error.code === 'ipc_handshake_rejected' && error.reason === 'bad_hello',
    );
    assert.ok(
      events.some(
        (event) =>
          event.message === 'ipc_handshake_rejected' &&
          event.data?.role === 'runner' &&
          event.data?.reason === 'bad_hello',
      ),
      JSON.stringify(events),
    );
  } finally {
    await server.close();
  }
});
