import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IDENTITY_START_SLACK_MS,
  WINDOWS_CIM_TIMEOUT_MS,
  createIdentityOps,
  isHermitRoleCommand,
  isHermitServerCommand,
  isHermitSupervisorCommand,
  isLegacyLstartToken,
  linuxIdentityFromProc,
  parseCommandRole,
  parseLinuxBootTime,
  parseLinuxProcStat,
  parsePsSnapshot,
  parseWindowsCimEntries,
  parseWindowsCimRawRows,
  parseWindowsCimRows,
  recordedIdentityMatches,
  windowsCimArgs,
  type AsyncExec,
  type ProcReader,
  type SyncExec,
} from '../../packages/platform/src/identity.ts';

function linuxStat(pid: number, comm: string, ppid = 1, pgrp = pid, starttime = 12345): string {
  // Fields after comm: state ppid pgrp ... (16 filler fields) starttime
  return `${pid} (${comm}) S ${ppid} ${pgrp} ${Array(16).fill('0').join(' ')} ${starttime}`;
}

function fakeProc(files: Record<string, string | Buffer | null>, listing: Record<string, string[]> = {}): ProcReader {
  return {
    readText(path: string) {
      const value = files[path];
      return typeof value === 'string' ? value : null;
    },
    readBuffer(path: string) {
      const value = files[path];
      return Buffer.isBuffer(value) ? value : null;
    },
    list(path: string) {
      return listing[path] ?? null;
    },
  };
}

test('Linux /proc stat splits at the last ")" when comm contains spaces and parentheses', () => {
  const stat = parseLinuxProcStat(linuxStat(42, 'weird ) name (x)', 7, 9, 54321));
  assert.deepEqual(stat, {
    pid: 42,
    comm: 'weird ) name (x)',
    state: 'S',
    ppid: 7,
    pgrp: 9,
    starttime: 54321,
  });
  assert.equal(parseLinuxProcStat('garbage'), null);
  assert.equal(parseLinuxProcStat('42 (x) S 1'), null);
});

test('Linux boot time prefers /proc/stat btime and falls back to /proc/uptime', () => {
  const statProc = fakeProc({ '/proc/stat': 'cpu  1 2 3\nbtime 1700000000\n' });
  assert.equal(parseLinuxBootTime(statProc, 1700000999000), 1700000000);

  const uptimeProc = fakeProc({ '/proc/uptime': '100.5 200.0\n' });
  assert.equal(parseLinuxBootTime(uptimeProc, 1700000100000), 1699999999);

  const none = fakeProc({});
  assert.equal(parseLinuxBootTime(none, 1700000100000), null);
});

test('Linux identity reads /proc stat, cmdline, btime and converts USER_HZ=100', () => {
  const proc = fakeProc({
    '/proc/stat': 'btime 1700000000\n',
    '/proc/42/stat': linuxStat(42, 'node', 1, 42, 12345),
    '/proc/42/cmdline': Buffer.from('node\0--import\0tsx\0/app/server/src/index.ts\0'),
  });
  const identity = linuxIdentityFromProc(proc, 42, 1700000000);
  assert.ok(identity);
  assert.equal(identity.startToken, 'linux:1700000000:12345');
  assert.equal(identity.startedAtMs, 1700000000 * 1000 + Math.round((12345 * 1000) / 100));
  assert.equal(identity.command, 'node --import tsx /app/server/src/index.ts');
  assert.equal(linuxIdentityFromProc(proc, 7, 1700000000), null);
  assert.equal(linuxIdentityFromProc(fakeProc({ '/proc/42/stat': linuxStat(99, 'x') }), 42, 1), null);
});

test('Linux identityOf falls back to ps and returns null when both /proc and ps fail', () => {
  const proc = fakeProc({});
  const execSync: SyncExec = (_file, args) => {
    if (args.includes('-p')) {
      return { stdout: 'Sun Dec 20 15:57:01 2026  node --import tsx /opt/hermit/server/src/index.ts\n', stderr: '' };
    }
    throw new Error('unexpected snapshot');
  };
  const ops = createIdentityOps({ platform: 'linux', proc, execSync });
  const identity = ops.identityOf(4321);
  assert.ok(identity);
  assert.equal(identity.startToken, 'Sun Dec 20 15:57:01 2026');
  assert.equal(identity.command, 'node --import tsx /opt/hermit/server/src/index.ts');

  const broken = createIdentityOps({
    platform: 'linux',
    proc,
    execSync: () => {
      throw new Error('ps missing');
    },
  });
  assert.equal(broken.identityOf(4321), null);
});

test('ps snapshot parses pid, ppid, pgid, normalized lstart and command', () => {
  const table = parsePsSnapshot(
    '  42     1    42 Sun Dec 20 15:57:01 2026 node --import tsx /opt/hermit/server/src/index.ts\n' +
      '  43    42    42 Sun  Dec 20 15:57:02 2026  helper --arg x\n',
  );
  assert.equal(table.get(42)?.ppid, 1);
  assert.equal(table.get(42)?.groupId, 42);
  assert.equal(table.get(42)?.identity.startToken, 'Sun Dec 20 15:57:01 2026');
  assert.equal(table.get(42)?.identity.startedAtMs, Date.UTC(2026, 11, 20, 15, 57, 1));
  assert.equal(table.get(43)?.identity.startToken, 'Sun Dec 20 15:57:02 2026');
  assert.equal(table.get(43)?.identity.command, 'helper --arg x');
});

test('Windows CIM query filters one pid, requests UTF-8 and exposes UTC ISO creation time', () => {
  const single = windowsCimArgs(42).join(' ');
  assert.match(single, /-Filter "ProcessId=42"/);
  assert.match(single, /Get-CimInstance Win32_Process/);
  assert.match(single, /\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/);
  assert.match(single, /chcp 65001/);
  assert.match(single, /ToUniversalTime\(\)\.ToString\('o'\)/);
  assert.match(single, /Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine/);
  const all = windowsCimArgs().join(' ');
  assert.doesNotMatch(all, /-Filter/);
  assert.match(all, /Get-CimInstance Win32_Process/);
});

test('Windows CIM parsing keeps UTF-8 commands and drops rows without CommandLine from full snapshots', () => {
  const stdout =
    '\uFEFF42\t1\t2026-12-20T15:57:01.000Z\tnode --import tsx C:\\项目\\server\\src\\index.ts\r\n' +
    '43\t1\t2026-12-20T15:57:02.000Z\t\r\n' +
    'not-a-row\r\n';
  const raw = parseWindowsCimRawRows(stdout);
  assert.equal(raw.length, 2);
  assert.equal(raw[0]?.command, 'node --import tsx C:\\项目\\server\\src\\index.ts');
  assert.equal(raw[1]?.command, '');
  const rows = parseWindowsCimRows(stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.createdAtMs, Date.UTC(2026, 11, 20, 15, 57, 1));
  const entries = parseWindowsCimEntries(stdout);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.groupId, null);
  assert.equal(entries[0]?.identity.startToken, `win32:${Date.UTC(2026, 11, 20, 15, 57, 1)}`);
});

test('Windows identityOf uses single-pid CIM output and returns null on empty or failed query', () => {
  const seen: string[][] = [];
  const execSync: SyncExec = (_file, args) => {
    seen.push(args);
    const script = args.join(' ');
    if (script.includes('ProcessId=42')) {
      return { stdout: '42\t1\t2026-12-20T15:57:01.000Z\tnode server\\src\\index.ts\n', stderr: '' };
    }
    if (script.includes('ProcessId=43')) return { stdout: '43\t1\t2026-12-20T15:57:02.000Z\t\n', stderr: '' };
    if (script.includes('ProcessId=44')) return { stdout: '', stderr: '' };
    throw new Error('cim timeout');
  };
  const ops = createIdentityOps({ platform: 'win32', execSync });
  const identity = ops.identityOf(42);
  assert.ok(identity);
  assert.equal(identity.startToken, `win32:${Date.UTC(2026, 11, 20, 15, 57, 1)}`);
  assert.equal(identity.command, 'node server\\src\\index.ts');
  assert.ok(seen.every((args) => args.join(' ').includes('-Filter "ProcessId=')));
  assert.equal(ops.identityOf(43), null, 'empty CommandLine is not an identity');
  assert.equal(ops.identityOf(44), null);
  assert.equal(ops.identityOf(45), null, 'query failure is null');
  assert.equal(ops.identityOf(0), null);
});

test('Windows observeAsync distinguishes found, absent, unverifiable empty command and query failure', async () => {
  const answers = new Map<string, () => Promise<{ stdout: string; stderr: string }>>();
  answers.set('42', async () => ({
    stdout: '42\t1\t2026-12-20T15:57:01.000Z\tnode --import tsx C:\\repo\\server\\src\\index.ts\n',
    stderr: '',
  }));
  answers.set('43', async () => ({ stdout: '43\t1\t2026-12-20T15:57:02.000Z\t\n', stderr: '' }));
  answers.set('44', async () => ({ stdout: '', stderr: '' }));
  answers.set('45', async () => {
    throw new Error('cim failed');
  });
  const exec: AsyncExec = (_file, args) => {
    const match = /ProcessId=(\d+)/.exec(args.join(' '));
    const handler = match ? answers.get(match[1]!) : undefined;
    if (!handler) return Promise.reject(new Error('unexpected query'));
    return handler();
  };
  const ops = createIdentityOps({ platform: 'win32', exec, execSync: () => ({ stdout: '', stderr: '' }) });
  assert.equal((await ops.observeAsync(42)).status, 'found');
  assert.equal((await ops.observeAsync(43)).status, 'unverifiable');
  assert.equal((await ops.observeAsync(44)).status, 'absent');
  assert.equal((await ops.observeAsync(45)).status, 'unverifiable');
  assert.equal((await ops.observeAsync(0)).status, 'unverifiable');
});

test('Windows CIM lookup timeout returns unverifiable without throwing', {
  timeout: WINDOWS_CIM_TIMEOUT_MS + 5_000,
}, async () => {
  const hangingExec: AsyncExec = () => new Promise<{ stdout: string; stderr: string }>(() => {});
  const ops = createIdentityOps({
    platform: 'win32',
    exec: hangingExec,
    execSync: () => ({ stdout: '', stderr: '' }),
  });
  const started = Date.now();
  const result = await ops.observeAsync(42);
  assert.equal(result.status, 'unverifiable');
  assert.ok(Date.now() - started >= WINDOWS_CIM_TIMEOUT_MS - 50);
});

test('command recognition accepts Windows backslashes and rejects unrelated lines', () => {
  assert.equal(isHermitServerCommand('node.exe --import tsx C:\\repo\\server\\src\\index.ts'), true);
  assert.equal(isHermitServerCommand('C:\\Users\\x\\hermit\\server\\src\\index.ts'), true);
  assert.equal(isHermitServerCommand('node C:\\repo\\other\\src\\index.ts'), false);
  assert.equal(isHermitServerCommand('node -e setInterval(()=>{},1000)'), false);
});

test('command recognition keeps the legacy index.ts rule and adds role entries', () => {
  assert.equal(isHermitServerCommand('tsx src/index.ts'), true);
  assert.equal(isHermitServerCommand('node --import tsx /app/server/src/index.ts'), true);
  assert.equal(isHermitServerCommand('/app/hermit/server/src/index.ts'), true);
  assert.equal(isHermitServerCommand('node /app/other/src/index.ts'), false);
  assert.equal(isHermitServerCommand('node --import tsx /app/server/src/index.ts --role=supervisor'), true);
  assert.equal(isHermitServerCommand('tsx src/index.ts --role=supervisor'), true);
  assert.equal(parseCommandRole('node --import tsx /app/server/src/index.ts --role=supervisor'), 'supervisor');

  assert.equal(isHermitServerCommand('node --import tsx /app/server/src/roles/api-main.ts --role=api'), true);
  assert.equal(isHermitServerCommand('tsx /srv/hermit/server/src/roles/runner-main.ts --role=runner'), true);
  assert.equal(
    isHermitServerCommand('node.exe --import tsx C:\\hermit\\server\\src\\roles\\api-main.ts --role=api'),
    true,
  );
  assert.equal(isHermitServerCommand('node /srv/hermit/server/src/roles/api-main.ts --role=api'), true);
  assert.equal(isHermitServerCommand('node /app/server/src/roles/api-main.ts --role=api'), true);
  assert.equal(isHermitServerCommand('node /other/roles/api-main.ts --role=api'), false);
  assert.equal(isHermitServerCommand('node /srv/hermit/server/src/roles/other-main.ts --role=api'), false);
});

test('parseCommandRole reads both role argument forms', () => {
  assert.equal(parseCommandRole('node /app/server/src/index.ts --role=supervisor'), 'supervisor');
  assert.equal(parseCommandRole('node /app/server/src/index.ts --role api'), 'api');
  assert.equal(parseCommandRole('node /app/server/src/roles/api-main.ts --role=api --role=runner'), 'api');
  assert.equal(parseCommandRole('node /app/server/src/index.ts'), null);
});

test('supervisor and role predicates classify anchor vs role entries', () => {
  const supervisorNoRole = 'node --import tsx /app/server/src/index.ts';
  const supervisorRole = 'node --import tsx /app/server/src/index.ts --role=supervisor';
  const apiOnAnchor = 'node --import tsx /app/server/src/index.ts --role=api';
  const apiEntry = 'node --import tsx /app/server/src/roles/api-main.ts --role=api';
  const runnerEntry = 'node --import tsx /app/server/src/roles/runner-main.ts --role=runner';

  assert.equal(isHermitSupervisorCommand(supervisorNoRole), true);
  assert.equal(isHermitSupervisorCommand(supervisorRole), true);
  assert.equal(isHermitSupervisorCommand(apiOnAnchor), false);
  assert.equal(isHermitSupervisorCommand(apiEntry), false);
  assert.equal(isHermitSupervisorCommand('node /app/other/src/index.ts'), false);

  assert.equal(isHermitRoleCommand(apiEntry), true);
  assert.equal(isHermitRoleCommand(apiEntry, 'api'), true);
  assert.equal(isHermitRoleCommand(apiEntry, 'runner'), false);
  assert.equal(isHermitRoleCommand(runnerEntry), true);
  assert.equal(isHermitRoleCommand(runnerEntry, 'runner'), true);
  assert.equal(isHermitRoleCommand(apiOnAnchor), true);
  assert.equal(isHermitRoleCommand(apiOnAnchor, 'api'), true);
  assert.equal(isHermitRoleCommand(supervisorNoRole), false);
  assert.equal(isHermitRoleCommand(supervisorRole), false);
  assert.equal(isHermitRoleCommand('node /app/other/server/src/roles/api-main.ts --role=api'), true);
});

test('legacy lstart tokens bridge only to new formats within the start-time slack', () => {
  const btime = 1700000000;
  const starttime = 12345;
  const startedAtMs = btime * 1000 + Math.round((starttime * 1000) / 100);
  const legacyMs = Date.UTC(2023, 10, 14, 22, 15, 23);
  const legacy = 'Tue Nov 14 22:15:23 2023';
  assert.equal(isLegacyLstartToken(legacy), true);
  const linuxLive = {
    startToken: `linux:${btime}:${starttime}`,
    startedAtMs,
    command: 'node --import tsx /app/server/src/index.ts',
  };
  assert.equal(
    recordedIdentityMatches(
      { pid: 42, processStart: legacy },
      { startToken: linuxLive.startToken, startedAtMs: legacyMs, command: linuxLive.command },
    ),
    true,
  );
  assert.equal(
    recordedIdentityMatches(
      { pid: 42, processStart: legacy },
      { ...linuxLive, startedAtMs: legacyMs + IDENTITY_START_SLACK_MS + 1_000 },
    ),
    false,
  );
  assert.equal(
    recordedIdentityMatches({ pid: 42, processStart: legacy }, { ...linuxLive, startToken: linuxLive.startToken }),
    true,
  );
  // Same-format tokens must match exactly even when start times are close.
  assert.equal(
    recordedIdentityMatches(
      { pid: 42, processStart: 'linux:1700000000:12345' },
      { ...linuxLive, startToken: 'linux:1700000000:12346' },
    ),
    false,
  );
  const winLive = {
    startToken: `win32:${legacyMs + 1_000}`,
    startedAtMs: legacyMs + 1_000,
    command: 'node.exe --import tsx C:\\repo\\server\\src\\index.ts',
  };
  assert.equal(recordedIdentityMatches({ pid: 42, processStart: legacy }, winLive), true);
  assert.equal(
    recordedIdentityMatches({ pid: 42, startedAt: new Date(startedAtMs + 500).toISOString() }, linuxLive),
    true,
  );
  assert.equal(
    recordedIdentityMatches(
      { pid: 42, startedAt: new Date(startedAtMs + IDENTITY_START_SLACK_MS + 5_000).toISOString() },
      linuxLive,
    ),
    false,
  );
});
