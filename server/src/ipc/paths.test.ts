import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IPC_SOCKET_MAX_BYTES,
  cleanupStaleIpcSocket,
  ipcKeyDirectory,
  ipcSocketCandidates,
  listenWithIpcFallback,
  prepareIpcKeyDirectory,
  resolveRecordedIpcSocketPath,
  selectIpcSocketCandidate,
  socketBaseName,
  windowsPipeName,
} from './paths.js';

const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
const tempRoots: string[] = [];

function makeTempDir(prefix = 'hipc-'): string {
  const dir = fs.mkdtempSync(path.join('/tmp', prefix));
  tempRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function sha(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function stateDirWithActualBytes(target: number, nameBytes: number, unit = 'a'): string {
  const prefix = '/tmp/hp-';
  const need = target - 5 - nameBytes;
  if (unit === 'a') {
    assert.ok(need >= prefix.length);
    return prefix + 'a'.repeat(need - prefix.length);
  }
  // Multibyte unit: keep the JS string length below the byte budget while the
  // UTF-8 byte length lands exactly on target.
  const unitBytes = Buffer.byteLength(unit);
  let byteLength = Buffer.byteLength(prefix);
  let out = prefix;
  while (byteLength + unitBytes <= need) {
    out += unit;
    byteLength += unitBytes;
  }
  while (byteLength < need) {
    out += 'x';
    byteLength += 1;
  }
  assert.equal(Buffer.byteLength(out), need);
  return out;
}

test('socket names derive from the same hash rules for ipc/api/runner', () => {
  const bootId = 'boot-abc_123';
  const apiBootId = 'api-boot-01';
  assert.equal(socketBaseName({ kind: 'ipc', bootId }), `ipc-${sha(bootId, 12)}.sock`);
  assert.equal(socketBaseName({ kind: 'api', apiBootId }), `api-${apiBootId}.sock`);
  assert.equal(
    socketBaseName({ kind: 'runner', bootId, generation: 7 }),
    `runner-7-${sha(`${bootId}:runner:7`, 8)}.sock`,
  );
});

test('socket names reject path traversal and malformed ids', () => {
  const invalid = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ipc_invalid_id';
  assert.throws(() => socketBaseName({ kind: 'api', apiBootId: '../evil' }), invalid);
  assert.throws(() => socketBaseName({ kind: 'ipc', bootId: 'a/b' }), invalid);
  assert.throws(() => socketBaseName({ kind: 'ipc', bootId: '' }), invalid);
  assert.throws(() => socketBaseName({ kind: 'runner', bootId: 'ok', generation: -1 }), invalid);
  assert.throws(() => socketBaseName({ kind: 'runner', bootId: 'ok', generation: 1.5 }), invalid);
});

test('103-byte budget is measured in UTF-8 bytes and falls back at 104', () => {
  assert.equal(IPC_SOCKET_MAX_BYTES, 103);
  const apiBootId = 'abcdef012345';
  const name = socketBaseName({ kind: 'api', apiBootId });
  const nameBytes = Buffer.byteLength(name);

  const exact = stateDirWithActualBytes(103, nameBytes);
  const exactActual = path.join(exact, 'run', name);
  assert.equal(Buffer.byteLength(exactActual), 103);
  const exactCandidates = ipcSocketCandidates({ kind: 'api', apiBootId }, { stateDir: exact, tmpdir: '/tmp' });
  assert.equal(exactCandidates[0]?.level, 'state');
  assert.equal(exactCandidates[0]?.recorded, `run/${name}`);
  assert.equal(exactCandidates[0]?.actual, exactActual);

  const over = stateDirWithActualBytes(104, nameBytes);
  const overActual = path.join(over, 'run', name);
  assert.equal(Buffer.byteLength(overActual), 104);
  const overCandidates = ipcSocketCandidates({ kind: 'api', apiBootId }, { stateDir: over, tmpdir: '/tmp' });
  assert.notEqual(overCandidates[0]?.level, 'state');
  assert.equal(overCandidates[0]?.level, 'tmp');
  assert.equal(overCandidates[0]?.actual, path.join('/tmp', `hermit-ipc-${uid}`, 'run', name));
  assert.equal(overCandidates[0]?.recorded, overCandidates[0]?.actual);
  assert.ok(overCandidates.some((candidate) => candidate.root === path.join('/tmp', `hermit-ipc-${uid}`)));
});

test('multibyte state directory uses byte length even when string length is under 103', () => {
  const apiBootId = 'abcdef012345';
  const nameBytes = Buffer.byteLength(socketBaseName({ kind: 'api', apiBootId }));
  const dir = stateDirWithActualBytes(104, nameBytes, '中');
  assert.ok(dir.length < 103);
  assert.ok(Buffer.byteLength(path.join(dir, 'run', socketBaseName({ kind: 'api', apiBootId }))) > 103);
  const candidates = ipcSocketCandidates({ kind: 'api', apiBootId }, { stateDir: dir, tmpdir: '/tmp' });
  assert.equal(
    candidates.some((candidate) => candidate.level === 'state'),
    false,
  );
  assert.equal(candidates[0]?.level, 'tmp');
});

test('long tmpdir falls all the way back to the system directory', () => {
  const stateDir = `/tmp/${'s'.repeat(80)}`;
  const longTmp = `/tmp/${'t'.repeat(80)}`;
  const candidates = ipcSocketCandidates({ kind: 'ipc', bootId: 'abcdef012345' }, { stateDir, tmpdir: longTmp });
  const systemBase = process.platform === 'darwin' ? '/private/tmp' : '/tmp';
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.level, 'system');
  assert.equal(
    candidates[0]?.actual,
    path.join(systemBase, `hermit-ipc-${uid}`, 'run', socketBaseName({ kind: 'ipc', bootId: 'abcdef012345' })),
  );
  assert.equal(candidates[0]?.root, path.join(systemBase, `hermit-ipc-${uid}`));
});

test('recorded socket paths resolve relative to state dir, absolute or pipe stay as-is', () => {
  assert.equal(resolveRecordedIpcSocketPath('/state/dir', 'run/api-x.sock'), '/state/dir/run/api-x.sock');
  assert.equal(resolveRecordedIpcSocketPath('/state/dir', '/abs/sock'), '/abs/sock');
  const pipe = '\\\\.\\pipe\\hermit-abc';
  assert.equal(resolveRecordedIpcSocketPath('/state/dir', pipe), pipe);
  const selected = selectIpcSocketCandidate({ kind: 'api', apiBootId: 'x' }, { stateDir: '/tmp/hp-1' });
  assert.equal(selected.level, 'state');
  assert.equal(selected.recorded, 'run/api-x.sock');
});

test('runner spec binds under run/ with a recorded relative path, falls back on long paths and keeps pipe naming deterministic', async () => {
  const bootId = 'boot-runner-1';
  const spec = { kind: 'runner' as const, bootId, generation: 4 };
  const name = `runner-4-${sha(`${bootId}:runner:4`, 8)}.sock`;
  const base = makeTempDir();
  const stateDir = path.join(base, 'st');
  fs.mkdirSync(stateDir);
  const server = net.createServer();
  const bound = await listenWithIpcFallback(server, spec, { stateDir });
  try {
    assert.equal(bound.level, 'state');
    assert.equal(bound.recorded, `run/${name}`);
    assert.equal(resolveRecordedIpcSocketPath(stateDir, bound.recorded), bound.actual);
    assert.equal(fs.statSync(bound.actual).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(stateDir, 'run')).mode & 0o777, 0o700);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // A state dir path that exceeds the sun_path budget records the absolute fallback address.
  const longState = `/tmp/${'s'.repeat(90)}`;
  const fallbackServer = net.createServer();
  const fallback = await listenWithIpcFallback(fallbackServer, spec, { stateDir: longState, tmpdir: '/tmp' });
  try {
    assert.notEqual(fallback.level, 'state');
    assert.equal(fallback.recorded, fallback.actual);
    assert.equal(path.isAbsolute(fallback.recorded), true);
    assert.equal(path.basename(fallback.actual), name);
  } finally {
    await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
    fs.rmSync(fallback.actual, { force: true });
  }

  // A regular file at STATE_DIR/run forces the next candidate and keeps it recorded as absolute.
  const blockedBase = makeTempDir();
  const blockedState = path.join(blockedBase, 'st');
  const tmpBase = path.join(blockedBase, 'tmpbase');
  fs.mkdirSync(blockedState);
  fs.mkdirSync(tmpBase);
  fs.writeFileSync(path.join(blockedState, 'run'), 'not a directory');
  const blockedServer = net.createServer();
  const blocked = await listenWithIpcFallback(blockedServer, spec, { stateDir: blockedState, tmpdir: tmpBase });
  try {
    assert.equal(blocked.level, 'tmp');
    assert.equal(blocked.recorded, blocked.actual);
    assert.equal(path.basename(blocked.actual), name);
  } finally {
    await new Promise<void>((resolve) => blockedServer.close(() => resolve()));
    fs.rmSync(blocked.actual, { force: true });
  }

  const pipe = `\\\\.\\pipe\\hermit-${sha(`c:/state/hermit:runner-4-${sha(`${bootId}:runner:4`, 8)}`, 16)}`;
  assert.equal(windowsPipeName('C:\\State\\Hermit\\', spec), pipe);
  assert.equal(windowsPipeName('c:/state/hermit', spec), pipe);
  assert.notEqual(windowsPipeName('c:/state/hermit', { ...spec, generation: 5 }), pipe);
  const pipeCandidates = ipcSocketCandidates(spec, { stateDir: 'C:\\State\\Hermit', platform: 'win32' });
  assert.equal(pipeCandidates.length, 1);
  assert.equal(pipeCandidates[0]?.level, 'pipe');
  assert.equal(pipeCandidates[0]?.actual, pipe);
  assert.equal(pipeCandidates[0]?.recorded, pipe);
});

test('Windows named pipe naming is deterministic from normalized state dir and identifier', () => {
  const bootId = 'boot-1';
  const spec = { kind: 'ipc' as const, bootId };
  const name = `ipc-${sha(bootId, 12)}`;
  const expected = `\\\\.\\pipe\\hermit-${sha(`c:/state/hermit:${name}`, 16)}`;
  assert.equal(windowsPipeName('C:\\State\\Hermit\\', spec), expected);
  assert.equal(windowsPipeName('c:/state/hermit', spec), expected);
  const candidates = ipcSocketCandidates(spec, { stateDir: 'C:\\State\\Hermit', platform: 'win32' });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.level, 'pipe');
  assert.equal(candidates[0]?.recorded, expected);
  assert.equal(candidates[0]?.actual, expected);
});

test('listenWithIpcFallback binds 0600 socket in 0700 dir and honors long-path fallback', async () => {
  const base = makeTempDir();
  const stateDir = path.join(base, 'st');
  fs.mkdirSync(stateDir);
  const server = net.createServer();
  const bound = await listenWithIpcFallback(server, { kind: 'api', apiBootId: 'abc123' }, { stateDir });
  try {
    assert.equal(bound.level, 'state');
    assert.equal(bound.recorded, 'run/api-abc123.sock');
    const sockStat = fs.statSync(bound.actual);
    assert.equal(sockStat.mode & 0o777, 0o600);
    const dirStat = fs.statSync(path.join(stateDir, 'run'));
    assert.equal(dirStat.mode & 0o777, 0o700);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const longState = `/tmp/${'s'.repeat(90)}`;
  const longTmp = `/tmp/${'t'.repeat(90)}`;
  const fallbackServer = net.createServer();
  const fallback = await listenWithIpcFallback(
    fallbackServer,
    { kind: 'api', apiBootId: 'fallback1' },
    { stateDir: longState, tmpdir: longTmp },
  );
  try {
    assert.equal(fallback.level, 'system');
    assert.equal(fs.lstatSync(fallback.actual).mode & 0o777, 0o600);
    assert.equal(fs.statSync(fallback.directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(fallback.directory).isSymbolicLink(), false);
  } finally {
    await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
    fs.rmSync(fallback.actual, { force: true });
  }
});

test('prepareIpcKeyDirectory creates runtime/ipc as private 0700 directories', async () => {
  const stateDir = makeTempDir();
  const dir = await prepareIpcKeyDirectory(stateDir);
  assert.equal(dir, ipcKeyDirectory(stateDir));
  assert.equal(fs.statSync(path.join(stateDir, 'runtime')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

async function createSocketFile(file: string, alive: boolean): Promise<{ close: () => Promise<void> }> {
  if (alive) {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, () => resolve());
    });
    return {
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  }
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import net from 'node:net'; const s = net.createServer(); s.listen(${JSON.stringify(file)}, () => console.log('ready'));`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise<void>((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`socket child did not start: ${err}`));
    }, 5000);
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  assert.equal(fs.lstatSync(file).isSocket(), true);
  return { close: async () => undefined };
}

test('stale cleanup unlinks only dead sockets owned by this uid', async () => {
  const dir = makeTempDir();
  const stale = path.join(dir, 'stale.sock');
  await createSocketFile(stale, false);
  assert.equal(await cleanupStaleIpcSocket(stale), true);
  assert.equal(fs.existsSync(stale), false);

  const live = path.join(dir, 'live.sock');
  const liveHandle = await createSocketFile(live, true);
  try {
    assert.equal(await cleanupStaleIpcSocket(live), false);
    assert.equal(fs.existsSync(live), true);
  } finally {
    await liveHandle.close();
  }

  const ordinary = path.join(dir, 'ordinary');
  fs.writeFileSync(ordinary, 'keep');
  assert.equal(await cleanupStaleIpcSocket(ordinary), false);
  assert.equal(fs.readFileSync(ordinary, 'utf8'), 'keep');

  const target = path.join(dir, 'target.sock');
  await createSocketFile(target, false);
  const link = path.join(dir, 'link.sock');
  fs.symlinkSync(target, link);
  assert.equal(await cleanupStaleIpcSocket(link), false);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  fs.unlinkSync(link);
  fs.unlinkSync(target);

  const otherOwnerCheck = path.join(dir, 'dead-other.sock');
  await createSocketFile(otherOwnerCheck, false);
  assert.equal(await cleanupStaleIpcSocket(otherOwnerCheck, uid + 1), false);
  assert.equal(fs.existsSync(otherOwnerCheck), true);
  fs.unlinkSync(otherOwnerCheck);
});

test('listenWithIpcFallback replaces a stale socket before binding', async () => {
  const base = makeTempDir();
  const stateDir = path.join(base, 'stale-bind');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(stateDir, 'run'), { mode: 0o700 });
  const sock = path.join(stateDir, 'run', 'api-old1.sock');
  await createSocketFile(sock, false);
  const server = net.createServer();
  const bound = await listenWithIpcFallback(server, { kind: 'api', apiBootId: 'old1' }, { stateDir });
  try {
    assert.equal(bound.level, 'state');
    assert.equal(bound.actual, sock);
    const response = await new Promise<string>((resolve, reject) => {
      const client = net.connect(sock, () => client.write('ping'));
      let data = '';
      client.on('error', reject);
      client.on('close', () => resolve(data));
      server.once('connection', (socket) => {
        socket.on('data', (chunk) => {
          data += chunk.toString();
          socket.end();
        });
      });
    });
    assert.equal(response, 'ping');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(sock, { force: true });
  }
});

test('os.tmpdir is used as fallback base when state dir path exceeds the budget', () => {
  const longState = path.join(os.tmpdir(), 'x'.repeat(120));
  const candidates = ipcSocketCandidates({ kind: 'api', apiBootId: 'a1' }, { stateDir: longState });
  assert.ok(candidates.length >= 1);
  assert.notEqual(candidates[0]?.level, 'state');
});

test('listenWithIpcFallback skips a candidate whose directory cannot be prepared', async () => {
  const base = makeTempDir();
  const stateDir = path.join(base, 'st');
  const tmpdir = path.join(base, 'tmpbase');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(tmpdir);
  // A regular file where `run/` must be a private directory makes the state
  // candidate unsafe; the listener must fall back to the next candidate.
  fs.writeFileSync(path.join(stateDir, 'run'), 'not a directory');
  const server = net.createServer();
  const bound = await listenWithIpcFallback(server, { kind: 'api', apiBootId: 'fb1' }, { stateDir, tmpdir });
  try {
    assert.equal(bound.level, 'tmp');
    assert.equal(bound.recorded, bound.actual);
    assert.equal(fs.lstatSync(bound.actual).isSocket(), true);
    assert.equal(fs.statSync(bound.directory).mode & 0o777, 0o700);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(bound.actual, { force: true });
  }
});
