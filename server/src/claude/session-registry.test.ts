import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The registry directory is resolved from the config at import time, so point
// it at a scratch tree before the module loads.
const configDir = mkdtempSync(path.join(tmpdir(), 'hermit-registry-'));
process.env.CLAUDE_CONFIG_DIR = configDir;
const sessionsDir = path.join(configDir, 'sessions');
mkdirSync(sessionsDir, { recursive: true });
// Same for the process breadcrumb this module now consults.
const stateDir = mkdtempSync(path.join(tmpdir(), 'hermit-registry-state-'));
process.env.HERMIT_STATE_DIR = stateDir;
const processesFile = path.join(stateDir, 'processes.json');

const {
  externalSessions,
  externalSessionsFresh,
  externalSessionsState,
  externalSource,
  hasControllingTty,
  parseTtyTable,
  probeInteractiveTty,
} = await import('./session-registry.js');

const CACHE_MS = 400;

/** The registry snapshot is cached; wait it out after rewriting the files. */
async function readRows() {
  await new Promise((resolve) => setTimeout(resolve, CACHE_MS + 20));
  return externalSessions();
}

function writeRow(file: string, row: Record<string, unknown>) {
  writeFileSync(path.join(sessionsDir, file), JSON.stringify(row));
}

function clearRows() {
  rmSync(sessionsDir, { recursive: true, force: true });
  mkdirSync(sessionsDir, { recursive: true });
}

test.beforeEach(() => {
  clearRows();
  writeFileSync(processesFile, JSON.stringify({ processes: [] }));
});

test('classifies desktop entrypoints', () => {
  for (const entrypoint of ['claude-desktop', 'claude-desktop-3p', 'local-agent', 'remote_desktop', 'remote_mobile']) {
    assert.equal(externalSource(entrypoint), 'desktop', entrypoint);
  }
});

test('classifies terminal entrypoints', () => {
  for (const entrypoint of [
    'cli',
    'mcp',
    'claude-vscode',
    'ssh-remote',
    'claude-code-github-action',
    'claude-coworker',
    'claude_in_slack',
    'claude-in-teams',
  ]) {
    assert.equal(externalSource(entrypoint), 'terminal', entrypoint);
  }
});

test('treats an SDK entrypoint as a generic external session', () => {
  // `sdk-ts` only says the Agent SDK started the writer; Hermit is one of many
  // such apps, so it must not be named as another Hermit.
  assert.equal(externalSource('sdk-ts'), 'external');
  assert.equal(externalSource('sdk-py'), 'external');
});

test('leaves unknown and missing entrypoints unclassified', () => {
  assert.equal(externalSource(undefined), 'unknown');
  assert.equal(externalSource(''), 'unknown');
  assert.equal(externalSource('some-new-host'), 'unknown');
});

test('a CLI this server spawned is not an external writer', async () => {
  // Hermit's own runs are `sdk-ts` rows too. The process breadcrumb is what
  // separates them from another SDK app holding the same transcript; without
  // it a finished turn is labelled "由外部会话发起".
  writeFileSync(
    processesFile,
    JSON.stringify({
      processes: [
        {
          id: 'claude:run-own:91735',
          kind: 'claude',
          pid: 91735,
          pgid: 91735,
          runId: 'run-own',
          command: 'claude --output-format stream-json',
          startedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  writeRow('91735.json', {
    sessionId: 'session-own',
    pid: 91735,
    entrypoint: 'sdk-ts',
    status: 'busy',
    updatedAt: 100,
  });
  writeRow('999999.json', {
    sessionId: 'session-other',
    pid: 999999,
    entrypoint: 'sdk-ts',
    status: 'busy',
    updatedAt: 100,
  });
  const rows = await readRows();
  assert.equal(rows.has('session-own'), false);
  assert.equal(rows.get('session-other')?.source, 'external');
  writeFileSync(processesFile, JSON.stringify({ processes: [] }));
});

test('the row holding the turn wins over the one merely left open', async () => {
  // Same transcript, two live processes: a desktop app session is generating
  // while a terminal CLI sits on it. The desktop row is read first, so a plain
  // last-write-wins map would name the terminal.
  writeRow('86148.json', {
    sessionId: 'session-a',
    pid: process.pid,
    entrypoint: 'claude-desktop-3p',
    status: 'busy',
    updatedAt: 100,
  });
  writeRow('86402.json', {
    sessionId: 'session-a',
    pid: process.pid,
    entrypoint: 'cli',
    status: 'idle',
    updatedAt: 200,
  });
  const row = (await readRows()).get('session-a');
  assert.equal(row?.source, 'desktop');
  assert.equal(row?.busy, true);
  assert.equal(row?.held, true);
});

test('a waiting row still describes the session', async () => {
  writeRow('86148.json', {
    sessionId: 'session-b',
    pid: process.pid,
    entrypoint: 'claude-desktop-3p',
    status: 'waiting',
    updatedAt: 100,
  });
  writeRow('86402.json', {
    sessionId: 'session-b',
    pid: process.pid,
    entrypoint: 'cli',
    status: 'idle',
    updatedAt: 300,
  });
  assert.equal((await readRows()).get('session-b')?.source, 'desktop');
});

test('with both idle the freshest row describes the session', async () => {
  writeRow('86148.json', {
    sessionId: 'session-c',
    pid: process.pid,
    entrypoint: 'claude-desktop-3p',
    status: 'idle',
    updatedAt: 100,
  });
  writeRow('86402.json', {
    sessionId: 'session-c',
    pid: process.pid,
    entrypoint: 'cli',
    status: 'idle',
    updatedAt: 200,
  });
  const row = (await readRows()).get('session-c');
  assert.equal(row?.source, 'terminal');
  // Idle is not dead: the app still owns the background tasks it started.
  assert.equal(row?.alive, true);
  assert.equal(row?.busy, false);
  assert.equal(row?.held, false);
});

test('an idle live row outranks a crashed fresher row', async () => {
  // The desktop app still holds the session; the terminal that resumed it has
  // crashed. Freshness alone would pick the dead row and call the session dead.
  writeRow('86148.json', {
    sessionId: 'session-e',
    pid: process.pid,
    entrypoint: 'claude-desktop-3p',
    status: 'idle',
    updatedAt: 100,
  });
  writeRow('86402.json', {
    sessionId: 'session-e',
    pid: 999999,
    entrypoint: 'cli',
    status: 'idle',
    updatedAt: 200,
  });
  const row = (await readRows()).get('session-e');
  assert.equal(row?.alive, true);
  assert.equal(row?.source, 'desktop');
});

test('a dead process holds nothing', async () => {
  writeRow('99999.json', {
    sessionId: 'session-d',
    pid: 999999,
    entrypoint: 'claude-desktop-3p',
    status: 'busy',
    updatedAt: 100,
  });
  const row = (await readRows()).get('session-d');
  assert.equal(row?.busy, false);
  assert.equal(row?.held, false);
  assert.equal(row?.alive, false);
});

test('statusUpdatedAt is read separately from the registry heartbeat', async () => {
  // The waiting episode must key on the status change, not on every heartbeat
  // write; both fields have to survive the read for that to work.
  writeRow('90101.json', {
    sessionId: 'session-status',
    pid: process.pid,
    entrypoint: 'cli',
    status: 'waiting',
    waitingFor: 'permission prompt',
    updatedAt: 500,
    statusUpdatedAt: 200,
  });
  const row = (await readRows()).get('session-status');
  assert.equal(row?.updatedAt, 500);
  assert.equal(row?.statusUpdatedAt, 200);
});

test('an older row without statusUpdatedAt falls back to updatedAt', async () => {
  writeRow('90102.json', {
    sessionId: 'session-legacy-status',
    pid: process.pid,
    entrypoint: 'cli',
    status: 'waiting',
    updatedAt: 700,
  });
  const row = (await readRows()).get('session-legacy-status');
  assert.equal(row?.statusUpdatedAt, 700);
});

test('tty values are classified down to real terminal devices', () => {
  for (const tty of ['ttys002', 'pts/0', 'tty1', 'console']) {
    assert.equal(hasControllingTty(tty), true, tty);
  }
  for (const tty of ['?', '??', '-', '', 'ttyS0', 'pts/']) {
    assert.equal(hasControllingTty(tty), false, tty);
  }
});

test('the ps table keeps each pid with its own tty', () => {
  const table = parseTtyTable('  123 ttys002\n  456 ??\nnot-a-row\n  789\n');
  assert.deepEqual(
    [...table],
    [
      [123, 'ttys002'],
      [456, '??'],
    ],
  );
});

test('an SDK row with a controlling terminal is a terminal writer', async () => {
  writeRow('71001.json', {
    sessionId: 'session-tty',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'busy',
    startedAt: 71_001,
    updatedAt: 100,
  });
  const changed = await probeInteractiveTty({ runPs: async () => `${process.pid} ttys002\n` });
  assert.equal(changed, true);
  const row = (await readRows()).get('session-tty');
  assert.equal(row?.source, 'terminal');
  assert.equal(row?.hasTty, true);
  assert.equal(row?.interactiveByTty, true);
});

test('an SDK row without a terminal stays a generic external session', async () => {
  writeRow('71002.json', {
    sessionId: 'session-no-tty',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'busy',
    startedAt: 71_002,
    updatedAt: 100,
  });
  await probeInteractiveTty({ runPs: async () => `${process.pid} ??\n` });
  const row = (await readRows()).get('session-no-tty');
  assert.equal(row?.source, 'external');
  assert.equal(row?.hasTty, false);
  assert.equal(row?.interactiveByTty, false);
});

test('a row without startedAt is not probed', async () => {
  writeRow('71003.json', {
    sessionId: 'session-no-start',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    updatedAt: 100,
  });
  let calls = 0;
  const changed = await probeInteractiveTty({
    runPs: async () => {
      calls += 1;
      return '';
    },
  });
  assert.equal(changed, false);
  assert.equal(calls, 0);
  const row = (await readRows()).get('session-no-start');
  assert.equal(row?.source, 'external');
  assert.equal(row?.hasTty, null);
});

test('a non-interactive kind is not probed', async () => {
  writeRow('71004.json', {
    sessionId: 'session-background',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'background',
    status: 'idle',
    startedAt: 71_004,
    updatedAt: 100,
  });
  let calls = 0;
  await probeInteractiveTty({
    runPs: async () => {
      calls += 1;
      return '';
    },
  });
  assert.equal(calls, 0);
  const row = (await readRows()).get('session-background');
  assert.equal(row?.source, 'external');
});

test('a dead pid does not inherit a terminal verdict', async () => {
  writeRow('71005.json', {
    sessionId: 'session-dead-tty',
    pid: 2_147_483_647,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    startedAt: 71_005,
    updatedAt: 100,
  });
  let calls = 0;
  await probeInteractiveTty({
    runPs: async () => {
      calls += 1;
      return '2147483647 ttys001\n';
    },
  });
  assert.equal(calls, 0);
  const row = (await readRows()).get('session-dead-tty');
  assert.equal(row?.source, 'external');
  assert.equal(row?.hasTty, null);
});

test('a cached pid answer does not start ps again', async () => {
  writeRow('71006.json', {
    sessionId: 'session-cached',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    startedAt: 71_006,
    updatedAt: 100,
  });
  assert.equal(await probeInteractiveTty({ runPs: async () => `${process.pid} ttys003\n` }), true);
  let calls = 0;
  const changed = await probeInteractiveTty({
    runPs: async () => {
      calls += 1;
      return '';
    },
  });
  assert.equal(changed, false);
  assert.equal(calls, 0);
});

test('a failed ps leaves the previous conclusion alone and can be retried', async () => {
  writeRow('71007.json', {
    sessionId: 'session-retry',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    startedAt: 71_007,
    updatedAt: 100,
  });
  const failed = await probeInteractiveTty({
    runPs: async () => {
      throw new Error('ps unavailable');
    },
  });
  assert.equal(failed, false);
  assert.equal((await readRows()).get('session-retry')?.source, 'external');

  assert.equal(await probeInteractiveTty({ runPs: async () => `${process.pid} ttys004\n` }), true);
  assert.equal((await readRows()).get('session-retry')?.source, 'terminal');
});

test('a fresh registry read applies the tty verdict', async () => {
  writeRow('71008.json', {
    sessionId: 'session-fresh',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    startedAt: 71_008,
    updatedAt: 100,
  });
  assert.equal((await readRows()).get('session-fresh')?.source, 'external');
  await probeInteractiveTty({ runPs: async () => `${process.pid} ttys005\n` });
  const fresh = externalSessionsFresh().get('session-fresh');
  assert.equal(fresh?.source, 'terminal');
  assert.equal(fresh?.interactiveByTty, true);
});

test('rows in one session are classified by their own pid', async () => {
  const child = spawn('sleep', ['5']);
  await once(child, 'spawn');
  const other = child.pid!;
  try {
    writeRow('71009.json', {
      sessionId: 'session-multi',
      pid: process.pid,
      entrypoint: 'sdk-ts',
      kind: 'interactive',
      status: 'idle',
      startedAt: 71_009,
      updatedAt: 100,
    });
    writeRow('71010.json', {
      sessionId: 'session-multi',
      pid: other,
      entrypoint: 'sdk-ts',
      kind: 'interactive',
      status: 'idle',
      startedAt: 71_010,
      updatedAt: 200,
    });
    await probeInteractiveTty({
      runPs: async () => `${process.pid} ttys006\n${other} ??\n`,
    });
    const row = (await readRows()).get('session-multi');
    // The newer row wins, but only with its own answer: it must not borrow the
    // terminal from the other row's pid.
    assert.equal(row?.pid, other);
    assert.equal(row?.source, 'external');
    assert.equal(row?.interactiveByTty, false);
  } finally {
    child.kill();
  }
});

test('exposes bg daemon kind/jobId and fresh state bypasses the cache', () => {
  writeRow('72001.json', {
    sessionId: 'session-bg-daemon',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'bg',
    jobId: 'aaaa1111',
    status: 'busy',
    startedAt: 72_001,
    updatedAt: 100,
  });
  const before = externalSessionsState(true);
  assert.equal(before.ok, true);
  const bg = before.rows.get('session-bg-daemon');
  assert.equal(bg?.kind, 'bg');
  assert.equal(bg?.jobId, 'aaaa1111');

  writeRow('72001.json', {
    sessionId: 'session-bg-daemon',
    pid: process.pid,
    entrypoint: 'sdk-ts',
    kind: 'interactive',
    status: 'idle',
    startedAt: 72_001,
    updatedAt: 200,
  });
  const cached = externalSessionsState();
  assert.equal(cached.rows.get('session-bg-daemon')?.kind, 'bg');
  const fresh = externalSessionsState(true);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.rows.get('session-bg-daemon')?.kind, 'interactive');
  assert.equal(fresh.rows.get('session-bg-daemon')?.jobId, null);
});
