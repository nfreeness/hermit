import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IDENTITY_START_SLACK_MS,
  collectTargets,
  createHostAdapter,
  createProcessOps,
  filterSsOutput,
  parseNetstatWindowsOutput,
  resolveSignalTarget,
  signalTarget,
  type AsyncExec,
  type ExecOutput,
  type KillFn,
  type ProcessSnapshot,
  type SyncExec,
} from '../../packages/platform/src/index.ts';

interface WinRow {
  pid: number;
  ppid: number;
  createdAtMs: number;
  cmd: string;
}

function winLine(row: WinRow): string {
  return `${row.pid}\t${row.ppid}\t${new Date(row.createdAtMs).toISOString()}\t${row.cmd}\n`;
}

const HERMIT_WIN = 'C:\\Program Files\\nodejs\\node.exe --import tsx C:\\Hermit\\server\\src\\index.ts';

function makeWindowsWorld(initial: WinRow[]) {
  const rows = new Map(initial.map((row) => [row.pid, row]));
  const alivePids = new Set(initial.map((row) => row.pid));
  const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
  let afterSnapshot: (() => void) | null = null;
  let observeOverride: ((pid: number) => Promise<ExecOutput> | ExecOutput) | null = null;

  const exec: AsyncExec = async (_file, args) => {
    const script = args.join(' ');
    const single = /ProcessId=(\d+)/.exec(script);
    if (single) {
      const pid = Number(single[1]);
      if (observeOverride) return observeOverride(pid);
      const row = rows.get(pid);
      return { stdout: row ? winLine(row) : '', stderr: '' };
    }
    const output = { stdout: [...rows.values()].map(winLine).join(''), stderr: '' };
    if (afterSnapshot) {
      const mutate = afterSnapshot;
      afterSnapshot = null;
      mutate();
    }
    return output;
  };
  const execSync: SyncExec = (_file, args) => {
    const script = args.join(' ');
    if (/ProcessId=\d+/.test(script)) throw new Error('sync single-pid query not expected');
    return { stdout: [...rows.values()].map(winLine).join(''), stderr: '' };
  };
  const alive = (pid: number) => alivePids.has(pid);
  const kill: KillFn = (pid, signal) => {
    kills.push({ pid, signal });
    if (signal !== 0) alivePids.delete(pid);
  };
  const sleep = async () => {};
  const adapter = createHostAdapter({
    platform: 'win32',
    exec,
    execSync,
    kill,
    alive,
    sleep,
    env: {},
  });
  return {
    rows,
    alivePids,
    kills,
    exec,
    execSync,
    adapter,
    setAfterSnapshot: (fn: () => void) => {
      afterSnapshot = fn;
    },
    setObserveOverride: (fn: ((pid: number) => Promise<ExecOutput> | ExecOutput) | null) => {
      observeOverride = fn;
    },
  };
}

test('collectTargets walks ppid ancestry deepest-first and skips missing intermediate subtrees', () => {
  const table: ProcessSnapshot = new Map([
    [1, { pid: 1, ppid: 0, groupId: null, identity: { startToken: 'win32:1', startedAtMs: 1, command: 'root' } }],
    [2, { pid: 2, ppid: 1, groupId: null, identity: { startToken: 'win32:2', startedAtMs: 2, command: 'mid' } }],
    [3, { pid: 3, ppid: 2, groupId: null, identity: { startToken: 'win32:3', startedAtMs: 3, command: 'leaf' } }],
    [4, { pid: 4, ppid: 1, groupId: null, identity: { startToken: 'win32:4', startedAtMs: 4, command: 'other' } }],
    [6, { pid: 6, ppid: 5, groupId: null, identity: { startToken: 'win32:6', startedAtMs: 6, command: 'orphan' } }],
  ]);
  const targets = collectTargets(table, 1);
  assert.deepEqual(
    targets.map((target) => target.pid),
    [3, 2, 4, 1],
  );
  const gap = new Map(table);
  gap.delete(2);
  assert.deepEqual(
    collectTargets(gap, 1).map((target) => target.pid),
    [4, 1],
    'a missing intermediate node makes its subtree unreachable',
  );
  // A dead leader still reaches direct children via ppid.
  const noRoot = new Map(table);
  noRoot.delete(1);
  assert.deepEqual(
    collectTargets(noRoot, 1).map((target) => target.pid),
    [3, 2, 4],
  );
});

test('collectTargets uses CreationDate only as an auxiliary gate for non-root members', () => {
  const rootStart = 100_000;
  const table: ProcessSnapshot = new Map([
    [
      10,
      {
        pid: 10,
        ppid: 1,
        groupId: null,
        identity: { startToken: 'win32:100000', startedAtMs: rootStart, command: 'root' },
      },
    ],
    [
      11,
      {
        pid: 11,
        ppid: 10,
        groupId: null,
        identity: { startToken: 'win32:97000', startedAtMs: rootStart - 3_000, command: 'child' },
      },
    ],
    [
      12,
      {
        pid: 12,
        ppid: 11,
        groupId: null,
        identity: { startToken: 'win32:97000', startedAtMs: rootStart - 3_000, command: 'grandchild' },
      },
    ],
    [
      13,
      {
        pid: 13,
        ppid: 10,
        groupId: null,
        identity: { startToken: 'win32:99900', startedAtMs: rootStart - 100, command: 'normal' },
      },
    ],
  ]);
  assert.deepEqual(
    collectTargets(table, 10).map((target) => target.pid),
    [13, 10],
    'an older child and its subtree are excluded',
  );
  assert.deepEqual(
    collectTargets(table, 10, { startedAt: rootStart }).map((target) => target.pid),
    [13, 10],
  );
  assert.deepEqual(
    collectTargets(table, 10, { startedAt: rootStart - 5_000 }).map((target) => target.pid),
    [13, 10],
  );
  // A record start newer than a legitimate child also excludes that child.
  assert.deepEqual(
    collectTargets(table, 10, { startedAt: rootStart + IDENTITY_START_SLACK_MS + 1 }).map((target) => target.pid),
    [10],
  );
});

test('Windows reapProcess does not kill anything when a pid is reused after the snapshot', async () => {
  const world = makeWindowsWorld([
    { pid: 100, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 101, ppid: 100, createdAtMs: 1_001, cmd: 'node.exe worker.js' },
  ]);
  world.setAfterSnapshot(() => {
    world.rows.set(101, { pid: 101, ppid: 1, createdAtMs: 5_000, cmd: 'node.exe unrelated.js' });
  });
  const result = await world.adapter.reapProcess(100, undefined, { graceMs: 0 });
  assert.equal(result, false);
  assert.deepEqual(world.kills, []);
});

test('Windows reapProcess does not kill when the root pid is reused after the snapshot', async () => {
  const world = makeWindowsWorld([
    { pid: 110, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 111, ppid: 110, createdAtMs: 1_001, cmd: 'node.exe worker.js' },
  ]);
  world.setAfterSnapshot(() => {
    world.rows.set(110, { pid: 110, ppid: 1, createdAtMs: 9_000, cmd: HERMIT_WIN });
  });
  const result = await world.adapter.reapProcess(110, undefined, { graceMs: 0 });
  assert.equal(result, false);
  assert.deepEqual(world.kills, []);
});

test('Windows reapProcess skips the whole tree when an intermediate node was replaced', async () => {
  const world = makeWindowsWorld([
    { pid: 200, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 201, ppid: 200, createdAtMs: 1_001, cmd: 'node.exe middle.js' },
    { pid: 202, ppid: 201, createdAtMs: 1_002, cmd: 'node.exe leaf.js' },
  ]);
  world.setAfterSnapshot(() => {
    world.rows.set(201, { pid: 201, ppid: 1, createdAtMs: 7_000, cmd: 'node.exe middle.js' });
  });
  const result = await world.adapter.reapProcess(200, undefined, { graceMs: 0 });
  assert.equal(result, false);
  assert.deepEqual(world.kills, []);
});

test('Windows single-pid query failure aborts all remaining kills', async () => {
  const world = makeWindowsWorld([
    { pid: 300, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 301, ppid: 300, createdAtMs: 1_001, cmd: 'node.exe worker.js' },
  ]);
  world.setObserveOverride((pid) => {
    if (pid === 300) throw new Error('CIM query failed');
    return { stdout: winLine(world.rows.get(pid)!), stderr: '' };
  });
  const result = await world.adapter.reapProcess(300, undefined, { graceMs: 0 });
  assert.equal(result, false);
  assert.deepEqual(world.kills, []);
});

test('Windows single-pid query timeout aborts all kills and reports unverifiable', { timeout: 12_000 }, async () => {
  const world = makeWindowsWorld([
    { pid: 310, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 311, ppid: 310, createdAtMs: 1_001, cmd: 'node.exe worker.js' },
  ]);
  world.setObserveOverride((pid) => {
    if (pid === 310) return new Promise<ExecOutput>(() => {});
    return { stdout: winLine(world.rows.get(pid)!), stderr: '' };
  });
  const result = await world.adapter.reapProcess(310, undefined, { graceMs: 0 });
  assert.equal(result, false);
  assert.deepEqual(world.kills, []);
});

test('Windows tree reap verifies each pid and kills only positive pids, deepest first', async () => {
  const world = makeWindowsWorld([
    { pid: 400, ppid: 1, createdAtMs: 1_000, cmd: HERMIT_WIN },
    { pid: 401, ppid: 400, createdAtMs: 1_001, cmd: 'node.exe middle.js' },
    { pid: 402, ppid: 401, createdAtMs: 1_002, cmd: 'node.exe leaf.js' },
  ]);
  const result = await world.adapter.reapProcess(400, undefined, { graceMs: 0 });
  assert.equal(result, true);
  assert.deepEqual(
    world.kills.map((kill) => kill.pid),
    [402, 401, 400],
  );
  assert.ok(world.kills.every((kill) => kill.pid > 0 && kill.signal === 'SIGTERM'));
  assert.equal(new Set(world.kills.map((kill) => kill.pid)).size, 3);
});

test('Windows terminateVerified requires a Hermit root and a matching fresh token', async () => {
  const world = makeWindowsWorld([
    { pid: 500, ppid: 1, createdAtMs: 2_000, cmd: HERMIT_WIN },
    { pid: 501, ppid: 500, createdAtMs: 2_001, cmd: 'node.exe child.js' },
  ]);
  const record = { pid: 500, processStart: 'win32:2000' };
  const ok = await world.adapter.terminateVerified(record, 'terminate');
  assert.equal(ok, 'done');
  assert.deepEqual(
    world.kills.map((kill) => kill.pid),
    [501, 500],
  );

  const wrongTokenWorld = makeWindowsWorld([{ pid: 510, ppid: 1, createdAtMs: 2_000, cmd: HERMIT_WIN }]);
  const wrong = await wrongTokenWorld.adapter.terminateVerified({ pid: 510, processStart: 'win32:1999' }, 'terminate');
  assert.equal(wrong, 'unverifiable');
  assert.deepEqual(wrongTokenWorld.kills, []);

  const nonHermitWorld = makeWindowsWorld([{ pid: 520, ppid: 1, createdAtMs: 2_000, cmd: 'node.exe not-hermit.js' }]);
  const nonHermit = await nonHermitWorld.adapter.terminateVerified(
    { pid: 520, processStart: 'win32:2000' },
    'terminate',
  );
  assert.equal(nonHermit, 'unverifiable');
  assert.deepEqual(nonHermitWorld.kills, []);

  const missingTokenWorld = makeWindowsWorld([{ pid: 530, ppid: 1, createdAtMs: 2_000, cmd: HERMIT_WIN }]);
  const missingToken = await missingTokenWorld.adapter.terminateVerified({ pid: 530 }, 'force');
  assert.equal(missingToken, 'unverifiable');
  assert.deepEqual(missingTokenWorld.kills, []);
});

test('Windows groupAlive checks root or descendants and stays conservative when the snapshot fails', () => {
  const world = makeWindowsWorld([
    { pid: 600, ppid: 1, createdAtMs: 1_000, cmd: 'root' },
    { pid: 601, ppid: 600, createdAtMs: 1_001, cmd: 'child' },
  ]);
  assert.equal(world.adapter.groupAlive(600), true);
  assert.equal(world.adapter.groupAlive(601), true);
  assert.equal(world.adapter.groupAlive(999), false);

  const blind = createHostAdapter({
    platform: 'win32',
    execSync: () => {
      throw new Error('snapshot failed');
    },
    exec: async () => {
      throw new Error('unused');
    },
    env: {},
  });
  assert.equal(blind.groupAlive(600), true, 'a missing snapshot cannot prove the group dead');
});

test('signalTarget only uses a negative process group on POSIX when pgid equals pid', () => {
  assert.equal(resolveSignalTarget(42, 42, 'linux'), -42);
  assert.equal(resolveSignalTarget(42, 43, 'linux'), 42);
  assert.equal(resolveSignalTarget(42, null, 'darwin'), 42);
  assert.equal(resolveSignalTarget(42, 42, 'win32'), 42);
  const calls: Array<[number, NodeJS.Signals | 0 | undefined]> = [];
  const kill: KillFn = (pid, signal) => {
    calls.push([pid, signal]);
  };
  assert.equal(signalTarget(7, 'SIGTERM', 7, 'linux', kill), true);
  assert.equal(signalTarget(7, 'SIGTERM', 7, 'win32', kill), true);
  assert.deepEqual(calls, [
    [-7, 'SIGTERM'],
    [7, 'SIGTERM'],
  ]);
  assert.equal(
    signalTarget(7, 'SIGKILL', 7, 'linux', () => {
      throw new Error('kill failed');
    }),
    false,
  );
});

test('POSIX reapVerified checks a fresh identity before signalling and skips unverifiable targets', async () => {
  const psByPid = new Map<number, string>([
    [700, 'Sun Dec 20 15:57:01 2026  node --import tsx /app/server/src/index.ts\n'],
  ]);
  const alivePids = new Set([700]);
  const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
  const execSync: SyncExec = (_file, args) => {
    const pid = Number(args[args.indexOf('-p') + 1]);
    return { stdout: psByPid.get(pid) ?? '', stderr: '' };
  };
  const adapter = createHostAdapter({
    platform: 'darwin',
    execSync,
    alive: (pid) => alivePids.has(pid),
    kill: (pid, signal) => {
      kills.push({ pid, signal });
      if (signal !== 0) alivePids.delete(pid);
    },
    sleep: async () => {},
    env: {},
  });
  const tree = {
    root: 700,
    targets: [{ pid: 700, processStart: 'Sun Dec 20 15:57:01 2026' }],
  };
  assert.equal(await adapter.reapVerified(tree, { graceMs: 0 }), true);
  assert.deepEqual(kills, [{ pid: 700, signal: 'SIGTERM' }]);

  // Token mismatch: abort without signalling.
  alivePids.add(700);
  kills.length = 0;
  psByPid.set(700, 'Mon Dec 21 10:00:00 2026  node --import tsx /app/server/src/index.ts\n');
  assert.equal(await adapter.reapVerified(tree, { graceMs: 0 }), false);
  assert.deepEqual(kills, []);

  // PS failure (unverifiable): abort without signalling.
  alivePids.add(700);
  psByPid.delete(700);
  assert.equal(await adapter.reapVerified(tree, { graceMs: 0 }), false);
  assert.deepEqual(kills, []);
});

test('port output parsing and default shells follow host rules', () => {
  const netstat = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:8787         0.0.0.0:0              LISTENING       1234',
    '  TCP    127.0.0.1:9999         0.0.0.0:0              LISTENING       1234',
  ].join('\r\n');
  assert.match(parseNetstatWindowsOutput(netstat, 8787) ?? '', /8787/);
  assert.equal(parseNetstatWindowsOutput(netstat, 1111), null);
  const ss = 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 128 0.0.0.0:8787 0.0.0.0:*\n';
  assert.match(filterSsOutput(ss, 8787) ?? '', /8787/);
  assert.equal(filterSsOutput(ss, 1111), null);

  const darwin = createHostAdapter({ platform: 'darwin', env: { SHELL: '/bin/zsh' } });
  assert.deepEqual(darwin.defaultShell(), { file: '/bin/zsh', args: ['-l'] });
  const darwinFallback = createHostAdapter({ platform: 'darwin', env: {} });
  assert.deepEqual(darwinFallback.defaultShell(), { file: '/bin/bash', args: ['-l'] });
  const winComspec = createHostAdapter({
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  assert.deepEqual(winComspec.defaultShell(), { file: 'C:\\Windows\\System32\\cmd.exe', args: ['/K'] });
  const winPwsh = createHostAdapter({
    platform: 'win32',
    env: {},
    pathExists: (file) => file === 'pwsh.exe',
  });
  assert.deepEqual(winPwsh.defaultShell(), { file: 'pwsh.exe', args: ['-NoLogo'] });
  const winFallback = createHostAdapter({
    platform: 'win32',
    env: {},
    pathExists: () => false,
  });
  assert.deepEqual(winFallback.defaultShell(), { file: 'cmd.exe', args: ['/K'] });
});

test('keepAwake spawns the host helper and stops it once; failures warn once and skip', () => {
  const spawns: Array<{ file: string; args: string[] }> = [];
  let killed = 0;
  let ended = false;
  const fakeChild = {
    kill: () => {
      killed += 1;
    },
    stdin: {
      end: () => {
        ended = true;
      },
      destroy: () => {},
    },
    on: () => {},
    unref: () => {},
  };
  const adapter = createProcessOps({
    platform: 'darwin',
    env: {},
    spawn: (file, args) => {
      spawns.push({ file, args });
      return fakeChild;
    },
  });
  const handle = adapter.keepAwake(4321);
  assert.ok(handle);
  assert.equal(spawns[0]?.file, '/usr/bin/caffeinate');
  assert.deepEqual(spawns[0]?.args, ['-i', '-s', '-w', '4321']);
  handle.stop();
  handle.stop();
  assert.equal(killed, 1);
  assert.equal(ended, true);

  const warnings: string[] = [];
  const broken = createProcessOps({
    platform: 'darwin',
    env: {},
    spawn: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(broken.keepAwake(1, { onWarn: (message) => warnings.push(message) }), null);
  assert.equal(broken.keepAwake(1, { onWarn: (message) => warnings.push(message) }), null);
  assert.equal(warnings.length, 1);
});
