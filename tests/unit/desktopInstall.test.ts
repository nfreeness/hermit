import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  PASS_THROUGH_ENV_KEYS,
  appLaunchEnv,
  classifyProcesses,
  dryRunLines,
  evaluateAttach,
  exitCodeForOutcome,
  findMatchingAttach,
  isAppMainCommand,
  isAppMainForPath,
  isHermitServerCommand,
  manualRollbackSteps,
  parseLogLines,
  planInterruptedRecovery,
  planLaunch,
  planRollback,
  resolveAppTarget,
  shellPidsForPath,
  shouldKeepBackup,
  stagingPaths,
} from '../../desktop/scripts/installPolicy.mjs';

const installScript = fileURLToPath(new URL('../../desktop/scripts/install.mjs', import.meta.url));
const localServerSource = fs.readFileSync(
  fileURLToPath(new URL('../../packages/runtime/src/localServer.ts', import.meta.url)),
  'utf8',
);

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function isolatedEnv(base: NodeJS.ProcessEnv, home: string, port: number, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_DESKTOP_')) delete env[key];
  }
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.HERMIT_DESKTOP_USER_DATA = path.join(home, 'userdata');
  return { ...env, ...extra };
}

function attachLine(overrides: Record<string, unknown> = {}, dataOverrides: Record<string, unknown> = {}) {
  return {
    ts: new Date().toISOString(),
    level: 'info',
    msg: 'server_attach',
    ...overrides,
    data: {
      mode: 'adopted',
      serverPid: 123,
      serverBuildId: 'desktop@0.2.2',
      serverPort: 8787,
      appVersion: '0.2.2',
      waitedMs: 12,
      ...dataOverrides,
    },
  };
}

test('resolveAppTarget defaults to /Applications and rejects isolated runs without an explicit non-default app', () => {
  const normal = resolveAppTarget({ env: {} });
  assert.equal(normal.ok, true);
  if (normal.ok) {
    assert.equal(normal.appPath, path.resolve('/Applications/Hermit.app'));
    assert.equal(normal.isolated, false);
    assert.equal(normal.parentDir, path.resolve('/Applications'));
  }

  const isolatedWithoutTarget = resolveAppTarget({ env: { HERMIT_DESKTOP_HOME: '/tmp/hermit-iso' } });
  assert.equal(isolatedWithoutTarget.ok, false);
  if (!isolatedWithoutTarget.ok) assert.match(isolatedWithoutTarget.reason, /隔离环境/);

  const isolatedApplicationsTarget = resolveAppTarget({
    appPathArg: '/Applications/Hermit.app',
    env: { HERMIT_DESKTOP_PORT: '9999' },
  });
  assert.equal(isolatedApplicationsTarget.ok, false);

  const isolatedExplicit = resolveAppTarget({
    appPathArg: '/tmp/hermit-iso/Hermit.app',
    env: { HERMIT_DESKTOP_HOME: '/tmp/hermit-iso-home' },
  });
  assert.equal(isolatedExplicit.ok, true);
  if (isolatedExplicit.ok) {
    assert.equal(isolatedExplicit.isolated, true);
    assert.equal(isolatedExplicit.parentDir, '/tmp/hermit-iso');
  }

  const envTarget = resolveAppTarget({
    env: { HERMIT_DESKTOP_HOME: '/tmp/hermit-home', HERMIT_DESKTOP_APP_PATH: '/tmp/hermit-env/Hermit.app' },
  });
  assert.equal(envTarget.ok, true);
  if (envTarget.ok) assert.equal(envTarget.appPath, '/tmp/hermit-env/Hermit.app');

  const argBeatsEnv = resolveAppTarget({
    appPathArg: '/tmp/hermit-arg/Hermit.app',
    env: { HERMIT_DESKTOP_HOME: '/tmp/hermit-home', HERMIT_DESKTOP_APP_PATH: '/tmp/hermit-env/Hermit.app' },
  });
  assert.equal(argBeatsEnv.ok, true);
  if (argBeatsEnv.ok) assert.equal(argBeatsEnv.appPath, '/tmp/hermit-arg/Hermit.app');

  assert.equal(resolveAppTarget({ appPathArg: '/tmp/not-an-app', env: {} }).ok, false);
  assert.equal(resolveAppTarget({ appPathArg: '/', env: {} }).ok, false);
  assert.equal(resolveAppTarget({ appPathArg: '/tmp/Hermit.app', env: {}, homeDir: '/tmp/Hermit.app' }).ok, false);
});

test('classifies app main processes and Hermit server processes without confusing Electron-as-Node', () => {
  const serverCommand =
    '/Applications/Hermit.app/Contents/MacOS/Hermit --import tsx /Applications/Hermit.app/Contents/Resources/stage/server/src/index.ts';
  const devServerCommand = '/opt/homebrew/bin/node /opt/homebrew/bin/tsx src/index.ts';
  const rows = [
    { pid: 101, command: '/Applications/Hermit.app/Contents/MacOS/Hermit' },
    { pid: 102, command: '/Users/me/Downloads/Hermit.app/Contents/MacOS/Hermit --inspect=9229' },
    { pid: 103, command: serverCommand },
    { pid: 104, command: devServerCommand },
    { pid: 105, command: '/usr/bin/something-else --flag' },
  ];
  assert.equal(isHermitServerCommand(serverCommand), true);
  assert.equal(isHermitServerCommand(devServerCommand), true);
  assert.equal(isHermitServerCommand('/usr/bin/something-else'), false);
  assert.equal(isAppMainCommand(serverCommand), false);
  assert.equal(isAppMainForPath(serverCommand, '/Applications/Hermit.app'), false);
  assert.equal(isAppMainForPath(rows[0].command, '/Applications/Hermit.app'), true);
  assert.equal(isAppMainForPath(rows[1].command, '/Applications/Hermit.app'), false);

  const classified = classifyProcesses(rows);
  assert.deepEqual(classified.appPids, [101, 102]);
  assert.deepEqual(classified.serverPids, [103, 104]);
  assert.deepEqual(shellPidsForPath(rows, '/Applications/Hermit.app'), [101]);
});

test('planLaunch uses open for the normal install and direct spawn with isolated env for acceptance', () => {
  const appPath = '/tmp/hermit-apps/Hermit.app';
  const normal = planLaunch({ appPath, isolated: false, env: { HERMIT_DESKTOP_HOME: '/tmp/ignored' } });
  assert.equal(normal.mode, 'open');
  assert.equal(normal.command, 'open');
  assert.deepEqual(normal.args, ['-a', appPath]);
  assert.deepEqual(normal.env, {});

  const env = {
    HERMIT_DESKTOP_HOME: '/tmp/hermit-home',
    HERMIT_DESKTOP_PORT: '18787',
    HERMIT_DESKTOP_USER_DATA: '/tmp/hermit-userdata',
    HERMIT_DESKTOP_STAGE_DIR: '/tmp/hermit-stage',
    HERMIT_LOG_LEVEL: 'info',
    CLAUDE_BIN: '/tmp/fake-claude-cli.mjs',
    CLAUDE_CONFIG_DIR: '/tmp/hermit-claude',
    CODEX_HOME: '/tmp/hermit-codex',
    UNRELATED_SECRET: 'must-not-be-forwarded',
  };
  const isolated = planLaunch({ appPath, isolated: true, env });
  assert.equal(isolated.mode, 'spawn');
  assert.equal(isolated.command, path.join(appPath, 'Contents', 'MacOS', 'Hermit'));
  assert.deepEqual(isolated.args, []);
  assert.equal(isolated.env.HERMIT_DESKTOP_HOME, '/tmp/hermit-home');
  assert.equal(isolated.env.HERMIT_DESKTOP_PORT, '18787');
  assert.equal(isolated.env.HERMIT_DESKTOP_USER_DATA, '/tmp/hermit-userdata');
  assert.equal(isolated.env.HERMIT_DESKTOP_STAGE_DIR, '/tmp/hermit-stage');
  assert.equal(isolated.env.CLAUDE_BIN, '/tmp/fake-claude-cli.mjs');
  assert.equal(isolated.env.CLAUDE_CONFIG_DIR, '/tmp/hermit-claude');
  assert.equal(isolated.env.CODEX_HOME, '/tmp/hermit-codex');
  assert.equal(isolated.env.UNRELATED_SECRET, undefined);
  for (const key of ['HERMIT_DESKTOP_HOME', 'HERMIT_DESKTOP_PORT', 'HERMIT_DESKTOP_USER_DATA']) {
    assert.ok(PASS_THROUGH_ENV_KEYS.includes(key));
  }
});

test('appLaunchEnv strips ELECTRON_RUN_AS_NODE so the installed app starts as Electron', () => {
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    PATH: '/usr/bin',
    HERMIT_DESKTOP_HOME: '/tmp/hermit-home',
  };
  const cleaned = appLaunchEnv(env);
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.PATH, '/usr/bin');
  assert.equal(cleaned.HERMIT_DESKTOP_HOME, '/tmp/hermit-home');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('staging, backup and interrupted-swap recovery stay in the target parent directory', () => {
  const appPath = '/tmp/hermit-target/Hermit.app';
  const paths = stagingPaths({ appPath, pid: 4242, nowMs: 1_700_000_000_000 });
  assert.equal(paths.parentDir, '/tmp/hermit-target');
  assert.equal(paths.staging, '/tmp/hermit-target/.Hermit.app.installing-4242');
  assert.equal(paths.backup, '/tmp/hermit-target/.Hermit.app.backup-1700000000000');
  assert.ok(!paths.staging.includes('/Applications'));
  assert.ok(!paths.backup.includes('/Applications'));

  const custom = stagingPaths({ appPath: '/tmp/hermit-target/Hermit-iso.app', pid: 1, nowMs: 2 });
  assert.equal(custom.parentDir, '/tmp/hermit-target');
  assert.equal(custom.appName, 'Hermit-iso.app');

  const entries = [
    '.Hermit.app.installing-1',
    '.Hermit.app.installing-2',
    '.Hermit.app.backup-100',
    '.Hermit.app.backup-200',
    'Other.app',
  ];
  const nowMs = 10_000_000;
  const mtimes = {
    '.Hermit.app.installing-1': nowMs - 7_200_000,
    '.Hermit.app.installing-2': nowMs - 1_000,
  };
  const restore = planInterruptedRecovery({
    entries,
    appName: 'Hermit.app',
    appExists: false,
    nowMs,
    mtimes,
  });
  assert.deepEqual(restore.removeStaging, ['.Hermit.app.installing-1']);
  assert.equal(restore.restoreBackup, '.Hermit.app.backup-200');
  assert.deepEqual(restore.warnBackups, []);

  const existing = planInterruptedRecovery({
    entries,
    appName: 'Hermit.app',
    appExists: true,
    nowMs,
    mtimes,
  });
  assert.equal(existing.restoreBackup, null);
  assert.deepEqual(existing.warnBackups, ['.Hermit.app.backup-100', '.Hermit.app.backup-200']);
});

test('parseLogLines and findMatchingAttach enforce the B4 serverPort field and exact attach identity', () => {
  const lines = parseLogLines(
    [
      'not json',
      '[]',
      JSON.stringify({ ts: new Date().toISOString(), msg: 'desktop_started', data: { pid: 1 } }),
      JSON.stringify(attachLine()),
    ].join('\n'),
  );
  assert.equal(lines.length, 2);

  const expected = { expectedVersion: '0.2.2', expectedPort: 8787, serverPid: 123, expectedMode: 'adopted' };
  assert.ok(findMatchingAttach(lines, expected));

  const legacyPort = [attachLine({}, { serverPort: undefined, port: 8787 })];
  assert.equal(findMatchingAttach(legacyPort, expected), null, 'legacy `port` must not satisfy B4 `serverPort`');
  assert.equal(findMatchingAttach([attachLine({}, { serverPort: 9999 })], expected), null);
  assert.equal(findMatchingAttach([attachLine({}, { appVersion: '0.2.1' })], expected), null);
  assert.equal(findMatchingAttach([attachLine({}, { serverPid: 124 })], expected), null);
  assert.equal(findMatchingAttach([attachLine({}, { mode: 'spawned' })], expected), null);

  const logAttach = localServerSource.slice(
    localServerSource.indexOf('private logAttach'),
    localServerSource.indexOf('private adopt('),
  );
  assert.match(logAttach, /serverPort:\s*this\.activePort/);
  assert.doesNotMatch(logAttach, /\bport:\s*this\.activePort/);

  const failureBlocks = [...localServerSource.matchAll(/server_attach_failed',\s*\{([\s\S]*?)\}\);/g)].map(
    (match) => match[1],
  );
  assert.ok(failureBlocks.length >= 5);
  for (const block of failureBlocks) {
    assert.match(block, /serverPort:/);
    assert.match(block, /appVersion:/);
    assert.doesNotMatch(block, /\bport:/);
  }
});

test('evaluateAttach waits for shell, health, server continuity, identity and matching attach log', () => {
  const base = {
    shellRunning: true,
    health: { ok: true, status: 200, body: { app: 'hermit', pid: 123, buildId: 'desktop@0.2.2' } },
    logLines: [attachLine()],
    expectedVersion: '0.2.2',
    expectedPort: 8787,
    expectedMode: 'adopted',
    beforeServerPid: 123,
    identityMatches: true,
  };
  const ok = evaluateAttach(base);
  assert.equal(ok.done, true);
  assert.equal(ok.serverPid, 123);
  assert.equal(ok.buildId, 'desktop@0.2.2');

  assert.equal(evaluateAttach({ ...base, shellRunning: false }).done, false);
  assert.equal(evaluateAttach({ ...base, health: { ok: false, status: 401, body: null } }).done, false);
  assert.equal(
    evaluateAttach({ ...base, health: { ok: true, status: 200, body: { app: 'other', pid: 123 } } }).done,
    false,
  );
  assert.equal(evaluateAttach({ ...base, health: { ok: true, status: 200, body: { app: 'hermit' } } }).done, false);
  assert.equal(
    evaluateAttach({
      ...base,
      health: { ok: true, status: 200, body: { app: 'hermit', pid: 124, buildId: 'desktop@0.2.2' } },
    }).done,
    false,
  );
  assert.equal(evaluateAttach({ ...base, identityMatches: false }).done, false);

  const spawnedAfterIdle = {
    ...base,
    health: { ok: true, status: 200, body: { app: 'hermit', pid: 124, buildId: 'desktop@0.2.3' } },
    logLines: [
      attachLine({}, { mode: 'spawned', serverPid: 124, appVersion: '0.2.3', serverBuildId: 'desktop@0.2.3' }),
    ],
    expectedVersion: '0.2.3',
    beforeIdle: true,
    identityMatches: false,
  };
  const restarted = evaluateAttach(spawnedAfterIdle);
  assert.equal(restarted.done, true);
  assert.equal(restarted.serverPid, 124);
  assert.equal(restarted.buildId, 'desktop@0.2.3');
  assert.ok(restarted.attach);
  assert.equal(restarted.attach.data?.mode, 'spawned');
  assert.equal(evaluateAttach({ ...spawnedAfterIdle, beforeIdle: false }).done, false);
  assert.equal(evaluateAttach({ ...spawnedAfterIdle, beforeIdle: undefined }).done, false);
  assert.equal(evaluateAttach({ ...spawnedAfterIdle, logLines: [attachLine()] }).done, false);

  assert.equal(evaluateAttach({ ...base, logLines: [] }).done, false);
  assert.equal(
    evaluateAttach({ ...base, logLines: [attachLine({}, { port: 8787, serverPort: undefined })] }).done,
    false,
  );
  assert.equal(evaluateAttach({ ...base, expectedMode: 'spawned' }).done, false);

  const spawned = evaluateAttach({
    ...base,
    health: { ok: true, status: 200, body: { app: 'hermit', pid: 456, buildId: 'desktop@0.2.2' } },
    logLines: [attachLine({}, { mode: 'spawned', serverPid: 456 })],
    expectedMode: 'spawned',
    beforeServerPid: null,
    identityMatches: true,
  });
  assert.equal(spawned.done, true);
  assert.equal(spawned.serverPid, 456);
});

test('rollback plans and exit codes map failure modes to 0/1/2', () => {
  assert.equal(planRollback({ hadOld: false, backupExists: false }).action, 'none');
  assert.equal(planRollback({ hadOld: false, backupExists: false }).exitCode, 1);
  assert.equal(planRollback({ hadOld: true, backupExists: false }).action, 'manual');
  assert.equal(planRollback({ hadOld: true, backupExists: false }).exitCode, 2);
  const restore = planRollback({ hadOld: true, backupExists: true });
  assert.equal(restore.action, 'restore');
  assert.equal(restore.restartOld, true);
  assert.equal(restore.exitCode, 1);

  assert.equal(exitCodeForOutcome('success'), EXIT_CODES.ok);
  assert.equal(exitCodeForOutcome('dry-run'), 0);
  assert.equal(exitCodeForOutcome('failed'), 1);
  assert.equal(exitCodeForOutcome('rollback_failed'), 2);
  assert.equal(exitCodeForOutcome('backup_missing'), 2);

  assert.equal(shouldKeepBackup({ hadOld: true, hadServer: true }), true);
  assert.equal(shouldKeepBackup({ hadOld: true, hadServer: true, runtimeLauncher: 'electron' }), true);
  assert.equal(shouldKeepBackup({ hadOld: true, hadServer: true, runtimeLauncher: 'node' }), false);
  assert.equal(shouldKeepBackup({ hadOld: true, hadServer: true, attachMode: 'spawned' }), false);
  assert.equal(
    shouldKeepBackup({ hadOld: true, hadServer: true, runtimeLauncher: 'electron', attachMode: 'spawned' }),
    false,
  );
  assert.equal(shouldKeepBackup({ hadOld: true, hadServer: false, runtimeLauncher: 'electron' }), false);
  assert.equal(shouldKeepBackup({ hadOld: false, hadServer: true, runtimeLauncher: 'electron' }), false);

  const steps = manualRollbackSteps({
    appPath: '/tmp/iso/Hermit.app',
    backupPath: '/tmp/iso/.Hermit.app.backup-1',
    isolated: true,
  });
  assert.ok(steps.some((step) => step.includes('/tmp/iso/.Hermit.app.backup-1')));
  assert.ok(steps.some((step) => step.includes('/tmp/iso/Hermit.app/Contents/MacOS/Hermit')));
  assert.ok(steps.some((step) => step.includes('不要停止 server')));
});

test('dry-run explains server continuity, attach validation, rollback and --force semantics', () => {
  const text = dryRunLines({
    appPath: '/tmp/iso/Hermit.app',
    source: '/tmp/source/Hermit.app',
    appPids: [11, 12],
    beforeHealth: { ok: true, status: 200, body: { pid: 77 } },
    hadServer: true,
    isolated: true,
    force: true,
  }).join('\n');
  assert.ok(!text.includes('停止 server'));
  assert.match(text, /保持 server 运行/);
  assert.match(text, /会话与任务继续/);
  assert.match(text, /--dry-run/);
  assert.match(text, /SIGTERM/);
  assert.match(text, /SIGKILL/);
  assert.match(text, /serverPort/);
  assert.match(text, /--force 跳过优雅等待/);
  assert.match(text, /只跳过等待旧壳优雅退出/);
  assert.match(text, /直接 spawn/);
  assert.match(text, /HERMIT_DESKTOP_\*/);
  assert.match(text, /退出码 1/);
  assert.match(text, /退出码 2/);
  assert.match(text, /pid=11, 12/);
  assert.match(text, /pid=77/);

  const noShell = dryRunLines({
    appPath: '/Applications/Hermit.app',
    source: '/tmp/source/Hermit.app',
    appPids: [],
    beforeHealth: null,
    hadServer: false,
    isolated: false,
  }).join('\n');
  assert.match(noShell, /当前没有运行中的 Hermit 壳/);
  assert.ok(!noShell.includes('直接 spawn'));
  assert.ok(!noShell.includes('--force'));
  assert.ok(!noShell.includes('停止 server'));
});

test('install.mjs CLI --dry-run accepts --app-path, keeps isolated env, and rejects isolated env without a target', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-install-cli-'));
  try {
    const source = path.join(dir, 'source', 'Hermit.app');
    fs.mkdirSync(source, { recursive: true });
    const target = path.join(dir, 'apps', 'Hermit.app');
    const home = path.join(dir, 'home');
    fs.mkdirSync(home, { recursive: true });
    const port = await freePort();
    const env = isolatedEnv(process.env, home, port);

    const result = spawnSync(process.execPath, [installScript, '--dry-run', '--app-path', target, '--source', source], {
      encoding: 'utf8',
      env,
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[install\]/);
    assert.match(result.stdout, /保持 server 运行/);
    assert.match(result.stdout, /会话与任务继续/);
    assert.match(result.stdout, /直接 spawn/);
    assert.ok(!result.stdout.includes('停止 server'));
    assert.ok(result.stdout.includes(target));

    const equalsForm = spawnSync(
      process.execPath,
      [installScript, '--dry-run', `--app-path=${target}`, '--source', source],
      { encoding: 'utf8', env, timeout: 20_000 },
    );
    assert.equal(equalsForm.status, 0, equalsForm.stderr);

    const missingTarget = spawnSync(process.execPath, [installScript, '--dry-run', '--source', source], {
      encoding: 'utf8',
      env,
      timeout: 20_000,
    });
    assert.equal(missingTarget.status, 1);
    assert.match(missingTarget.stderr, /隔离环境/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.mjs source orchestrates shells only and no longer stops the server or rejects busy sessions', () => {
  const source = fs.readFileSync(installScript, 'utf8');
  assert.doesNotMatch(source, /osascript/);
  assert.doesNotMatch(source, /\bstopServer\b/);
  assert.doesNotMatch(source, /\breapRegistered\b/);
  assert.doesNotMatch(source, /activeRuns\s*>\s*0\s*\|\|\s*activeTasks\s*>\s*0/);
  assert.doesNotMatch(source, /await\s+server\.stop/);
  assert.match(source, /--app-path/);
  assert.match(source, /planLaunch/);
  assert.match(source, /appLaunchEnv\(process\.env\)/);
  assert.match(source, /evaluateAttach/);
  assert.match(source, /planRollback/);
  assert.match(source, /exitCodeForOutcome\(/);
  assert.match(source, /shouldKeepBackup/);
});
