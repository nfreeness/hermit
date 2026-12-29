import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildLaunchAgentPlist,
  buildSystemdUnit,
  buildTaskSchedulerXml,
  createServiceController,
  escapeSystemdEnvValue,
  parseLaunchAgentPlist,
  parseLaunchctlPrint,
  parseSchtasksQuery,
  parseSystemctlEnabled,
  parseSystemctlMainPid,
  parseTaskSchedulerXml,
  serviceHomeSuffix,
  serviceLabel,
  systemdEnvironmentLine,
  type ServiceCommand,
  type ServiceCommandResult,
  type ServiceRunner,
} from '../../packages/platform/src/index.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-platform-service-'));
test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

function ok(stdout = ''): ServiceCommandResult {
  return { ok: true, stdout, stderr: '', code: 0 };
}

function fail(stderr: string, code: string | number | null = 1, stdout = ''): ServiceCommandResult {
  return { ok: false, stdout, stderr, code };
}

function fakeRunner(
  handler: (command: ServiceCommand, index: number) => ServiceCommandResult | Promise<ServiceCommandResult>,
): { runner: ServiceRunner; calls: ServiceCommand[] } {
  const calls: ServiceCommand[] = [];
  const runner: ServiceRunner = async (command) => {
    calls.push(command);
    return handler(command, calls.length - 1);
  };
  return { runner, calls };
}

test('launchd plist encodes KeepAlive SuccessfulExit=false, throttle, background type and logs', () => {
  const xml = buildLaunchAgentPlist({
    label: 'dev.hermitai.server',
    nodePath: '/opt/node/bin/node',
    entryPath: '/Users/a/Hermit/server/src/index.ts',
    workingDirectory: '/Users/a/Hermit/server',
    logsDir: '/Users/a/.hermit-ai/logs',
    env: { HERMIT_STATE_DIR: '/Users/a/.hermit-ai', HERMIT_SERVICE_MANAGED: '1' },
  });
  assert.match(xml, /<key>Label<\/key>\s*<string>dev\.hermitai\.server<\/string>/);
  assert.match(
    xml,
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/node\/bin\/node<\/string>\s*<string>--import<\/string>\s*<string>tsx<\/string>\s*<string>\/Users\/a\/Hermit\/server\/src\/index\.ts<\/string>/,
  );
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(xml, /<key>ProcessType<\/key>\s*<string>Background<\/string>/);
  assert.match(xml, /<key>StandardOutPath<\/key>\s*<string>\/Users\/a\/\.hermit-ai\/logs\/service\.out\.log<\/string>/);
  assert.match(
    xml,
    /<key>StandardErrorPath<\/key>\s*<string>\/Users\/a\/\.hermit-ai\/logs\/service\.err\.log<\/string>/,
  );
  const parsed = parseLaunchAgentPlist(xml);
  assert.equal(parsed.label, 'dev.hermitai.server');
  assert.deepEqual(parsed.programArguments, [
    '/opt/node/bin/node',
    '--import',
    'tsx',
    '/Users/a/Hermit/server/src/index.ts',
  ]);
  assert.deepEqual(parsed.environment, {
    HERMIT_SERVICE_MANAGED: '1',
    HERMIT_STATE_DIR: '/Users/a/.hermit-ai',
  });

  const escaped = buildLaunchAgentPlist({
    label: 'dev.<&>',
    nodePath: '/opt/a&b/node',
    entryPath: '/opt/"quoted"/index.ts',
    workingDirectory: '/opt/a&b',
    logsDir: '/logs/<x>',
    env: { KEY: 'a&b<c>"d\'' },
  });
  assert.match(escaped, /dev\.&lt;&amp;&gt;/);
  assert.deepEqual(parseLaunchAgentPlist(escaped).environment, { KEY: 'a&b<c>"d\'' });
});

test('systemd unit encodes restart limits, exit-code protection, quoting and environment escaping', () => {
  const unit = buildSystemdUnit({
    nodePath: '/opt/my node/bin/node',
    entryPath: '/opt/hermit/server/src/index.ts',
    workingDirectory: '/Users/a/Hermit/server',
    env: { Z: 'last', A: '50% "quoted" \\path' },
  });
  assert.match(unit, /^\[Unit\]$/m);
  assert.match(unit, /^Description=Hermit Server$/m);
  assert.match(unit, /^After=network\.target$/m);
  assert.match(unit, /^StartLimitIntervalSec=300$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
  assert.match(unit, /^Type=simple$/m);
  assert.match(unit, /^ExecStart="\/opt\/my node\/bin\/node" --import tsx \/opt\/hermit\/server\/src\/index\.ts$/m);
  assert.match(unit, /^WorkingDirectory=\/Users\/a\/Hermit\/server$/m);
  assert.match(unit, /^Environment="A=50%% \\"quoted\\" \\\\path"$/m);
  assert.match(unit, /^Environment="Z=last"$/m);
  assert.ok(unit.indexOf('Environment="A=') < unit.indexOf('Environment="Z='));
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartSec=5$/m);
  assert.match(unit, /^RestartPreventExitStatus=75$/m);
  assert.match(unit, /^TimeoutStopSec=10$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);

  assert.equal(escapeSystemdEnvValue('100%'), '100%%');
  assert.throws(() => escapeSystemdEnvValue('line\nbreak'));
  assert.equal(systemdEnvironmentLine('HERMIT_SERVICE_MANAGED', '1'), 'Environment="HERMIT_SERVICE_MANAGED=1"');
  assert.throws(() => systemdEnvironmentLine('BAD-KEY', '1'), /invalid systemd environment key/);
  assert.match(unit, /^Description=Hermit Server$/m);
});

test('Task Scheduler XML uses logon interactive trigger, no-battery block, PT0S limit and explicit Hidden=false', () => {
  const xml = buildTaskSchedulerXml({
    userId: 'DOMAIN\\user',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    entryPath: 'C:\\Users\\A & B\\hermit\\server\\src\\index.ts',
    workingDirectory: 'C:\\Users\\A & B\\hermit',
    description: '<Hermit & "Server">',
    restartCount: 3,
  });
  assert.match(xml, /<LogonTrigger>/);
  assert.match(xml, /<UserId>DOMAIN\\user<\/UserId>/);
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>3<\/Count>\s*<\/RestartOnFailure>/);
  assert.match(xml, /<!-- Hidden only affects UI visibility; it does not hide a console window\. -->/);
  assert.match(xml, /<Hidden>false<\/Hidden>/);
  assert.match(xml, /<Description>&lt;Hermit &amp; &quot;Server&quot;&gt;<\/Description>/);
  assert.ok(xml.includes('C:\\Users\\A &amp; B\\hermit\\server\\src\\index.ts'));
  assert.equal(xml.includes('<Hidden>true</Hidden>'), false);

  const parsed = parseTaskSchedulerXml(xml);
  assert.equal(parsed.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(parsed.arguments, '--import tsx "C:\\Users\\A & B\\hermit\\server\\src\\index.ts"');
  assert.equal(parsed.workingDirectory, 'C:\\Users\\A & B\\hermit');
  assert.equal(parsed.hidden, 'false');
});

test('service labels use default names and a stable per-home hash for non-default homes', () => {
  const defaultHome = path.join(root, 'default-home');
  const other = path.join(root, 'other-home');
  const suffix = serviceHomeSuffix(other);
  assert.match(suffix, /^[a-f0-9]{8}$/);
  assert.equal(serviceHomeSuffix(other), serviceHomeSuffix(`${other}${path.sep}`));
  assert.equal(serviceLabel('darwin', defaultHome, defaultHome), 'dev.hermitai.server');
  assert.equal(serviceLabel('darwin', other, defaultHome), `dev.hermitai.server.${suffix}`);
  assert.equal(serviceLabel('linux', defaultHome, defaultHome), 'hermit.service');
  assert.equal(serviceLabel('linux', other, defaultHome), `hermit.${suffix}.service`);
  assert.equal(serviceLabel('win32', defaultHome, defaultHome), 'Hermit Server');
  assert.equal(serviceLabel('win32', other, defaultHome), `Hermit Server.${suffix}`);
});

test('service output parsers classify launchctl, systemctl and schtasks states', () => {
  assert.deepEqual(parseLaunchctlPrint('state = running\npid = 123\nlast exit code = 0\n'), {
    loaded: true,
    running: true,
    pid: 123,
    lastResult: '0',
  });
  assert.deepEqual(parseLaunchctlPrint('state = waiting\npid = 0\n'), { loaded: true, running: false });
  assert.equal(parseLaunchctlPrint('state = waiting\n').running, false);
  assert.equal(parseLaunchctlPrint('').loaded, false);
  assert.equal(parseSystemctlMainPid('4321\n'), 4321);
  assert.equal(parseSystemctlMainPid('0\n'), null);
  assert.equal(parseSystemctlMainPid(''), null);
  assert.equal(parseSystemctlEnabled('enabled\n'), 'enabled');
  assert.equal(parseSystemctlEnabled('enabled-runtime'), 'enabled');
  assert.equal(parseSystemctlEnabled('disabled'), 'disabled');
  assert.equal(parseSystemctlEnabled('masked'), 'disabled');
  assert.equal(parseSystemctlEnabled('unknown'), null);
  assert.deepEqual(parseSchtasksQuery('Scheduled Task State: Disabled\nStatus: Running\nLast Run Result: 0x1\n'), {
    enabled: false,
    running: true,
    lastResult: '0x1',
  });
});

test('Linux service install, status, start, stop and uninstall run the expected commands without real systemctl', async () => {
  const home = tempDir('linux-home');
  const systemdUserDir = path.join(home, 'systemd-user');
  let unitFileExists = false;
  const { runner, calls } = fakeRunner((command) => {
    const args = command.args.join(' ');
    if (command.file !== 'systemctl') throw new Error(`unexpected file ${command.file}`);
    if (args.includes('show-environment')) return ok('PATH=/usr/bin');
    if (args.includes('daemon-reload')) return ok();
    if (args.includes('enable ') && !args.includes('is-enabled')) return ok();
    if (args.includes('disable --now')) return ok();
    if (args.includes('start ') && !args.includes('is-active')) return ok();
    if (args.includes('stop ') && !args.includes('is-active')) return ok();
    if (args.includes('is-enabled')) return ok('enabled\n');
    if (args.includes('is-active')) return ok('active\n');
    return fail('unexpected systemctl command');
  });
  const controller = createServiceController({
    platform: 'linux',
    home,
    defaultHome: home,
    systemdUserDir,
    runner,
    env: {},
  });
  assert.equal(controller.label, 'hermit.service');
  assert.equal(controller.kind, 'systemd');
  assert.equal(controller.definitionPath, path.join(systemdUserDir, 'hermit.service'));

  // File existence in the real status path is checked before runner responses.
  const fsWrap = controller;
  const install = await fsWrap.install({
    nodePath: '/opt/node',
    entryPath: '/opt/hermit/server/src/index.ts',
    workingDirectory: '/opt/hermit/server',
    logsDir: path.join(home, 'logs'),
    env: { HERMIT_SERVICE_MANAGED: '1' },
  });
  assert.equal(install.ok, true, JSON.stringify(install));
  unitFileExists = existsSync(path.join(systemdUserDir, 'hermit.service'));
  assert.equal(unitFileExists, true);
  assert.equal(statSync(path.join(systemdUserDir, 'hermit.service')).mode & 0o777, 0o600);
  assert.match(readFileSync(path.join(systemdUserDir, 'hermit.service'), 'utf8'), /HERMIT_SERVICE_MANAGED=1/);
  assert.equal(install.status?.state, 'installed_enabled');
  assert.equal(install.status?.running, true);
  assert.deepEqual(
    calls.slice(0, 4).map((call) => `${call.file} ${call.args.join(' ')}`),
    [
      'systemctl --user show-environment',
      'systemctl --user daemon-reload',
      'systemctl --user enable hermit.service',
      'systemctl --user is-enabled hermit.service',
    ],
  );

  const started = await controller.startService();
  assert.equal(started.ok, true);
  assert.equal(started.status?.running, true);
  assert.ok(calls.some((call) => call.args.join(' ') === '--user start hermit.service'));

  const stopped = await controller.stopService();
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status?.running, false);
  assert.ok(calls.some((call) => call.args.join(' ') === '--user stop hermit.service'));

  const uninstalled = await controller.uninstall();
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status?.state, 'not_installed');
  assert.equal(existsSync(path.join(systemdUserDir, 'hermit.service')), false);
  assert.ok(calls.some((call) => call.args.join(' ') === '--user disable --now hermit.service'));
  assert.equal(
    calls.filter((call) => call.args.includes('daemon-reload')).length,
    2,
    'install and uninstall both reload the user manager',
  );
});

test('Linux unsupported probes report no_systemd or access_denied without writing unit files', async () => {
  const home = tempDir('linux-unsupported');
  const systemdUserDir = path.join(home, 'systemd-user');
  for (const [result, reason] of [
    [fail('Failed to connect to bus: No medium found'), 'no_systemd'],
    [fail('', 'ENOENT'), 'no_systemd'],
    [fail('Access is denied'), 'access_denied'],
  ] as const) {
    const { runner } = fakeRunner(() => result);
    const controller = createServiceController({
      platform: 'linux',
      home,
      defaultHome: home,
      systemdUserDir,
      runner,
      env: {},
    });
    const status = await controller.status();
    assert.equal(status.state, 'unsupported');
    assert.equal(status.kind, 'systemd');
    assert.equal(status.reason, reason);
    const install = await controller.install();
    assert.equal(install.ok, false);
    assert.equal(install.reason, reason);
    assert.equal(existsSync(path.join(systemdUserDir, 'hermit.service')), false);
  }
});

test('macOS service install, status, start, stop and uninstall drive launchctl in order', async () => {
  const home = tempDir('darwin-home');
  const launchAgentsDir = path.join(home, 'LaunchAgents');
  let installed = false;
  const { runner, calls } = fakeRunner((command) => {
    if (command.file !== 'launchctl') throw new Error(`unexpected file ${command.file}`);
    const args = command.args.join(' ');
    if (args === 'version') return ok('launchctl version 1');
    if (args.startsWith('print ')) {
      if (!installed) return fail('Could not find service');
      return ok('state = running\npid = 321\nlast exit code = 0\n');
    }
    if (args.startsWith('bootstrap ')) {
      installed = true;
      return ok();
    }
    if (args.startsWith('bootout ')) {
      installed = false;
      return ok();
    }
    if (args.startsWith('enable ') || args.startsWith('kickstart ') || args.startsWith('kill ')) return ok();
    return fail(`unexpected launchctl ${args}`);
  });
  const controller = createServiceController({
    platform: 'darwin',
    home,
    defaultHome: home,
    uid: 501,
    launchAgentsDir,
    runner,
    env: {},
  });
  const plistPath = path.join(launchAgentsDir, 'dev.hermitai.server.plist');
  assert.equal(controller.definitionPath, plistPath);
  const install = await controller.install({
    nodePath: '/opt/node',
    entryPath: '/opt/Hermit/server/src/index.ts',
    workingDirectory: '/opt/Hermit/server',
    logsDir: path.join(home, 'logs'),
  });
  assert.equal(install.ok, true, JSON.stringify(install));
  assert.equal(install.status?.state, 'installed_enabled');
  assert.equal(install.status?.running, true);
  assert.equal(install.status?.lastResult, '0');
  assert.equal(existsSync(plistPath), true);
  assert.equal(statSync(plistPath).mode & 0o777, 0o600);
  assert.deepEqual(
    calls.slice(0, 5).map((call) => `${call.file} ${call.args.join(' ')}`),
    [
      'launchctl version',
      'launchctl print gui/501/dev.hermitai.server',
      'launchctl bootstrap gui/501 ' + plistPath,
      'launchctl enable gui/501/dev.hermitai.server',
      'launchctl print gui/501/dev.hermitai.server',
    ],
  );

  const started = await controller.startService();
  assert.equal(started.ok, true);
  assert.ok(calls.some((call) => call.args.join(' ') === 'kickstart gui/501/dev.hermitai.server'));
  const stopped = await controller.stopService();
  assert.equal(stopped.ok, true);
  assert.ok(calls.some((call) => call.args.join(' ') === 'kill SIGTERM gui/501/dev.hermitai.server'));
  const uninstalled = await controller.uninstall();
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status?.state, 'not_installed');
  assert.equal(existsSync(plistPath), false);
  assert.ok(calls.some((call) => call.args.join(' ') === 'bootout gui/501/dev.hermitai.server'));
});

test('macOS install bootouts an existing loaded service before bootstrap and reports access denied', async () => {
  const home = tempDir('darwin-reinstall');
  const launchAgentsDir = path.join(home, 'LaunchAgents');
  const printOk = true;
  const { runner, calls } = fakeRunner((command) => {
    const args = command.args.join(' ');
    if (args === 'version') return ok();
    if (args.startsWith('print ')) return printOk ? ok('state = running\n') : fail('Could not find service');
    if (args.startsWith('bootstrap ')) return fail('Access is denied');
    if (args.startsWith('bootout ')) return ok();
    return ok();
  });
  const controller = createServiceController({
    platform: 'darwin',
    home,
    defaultHome: home,
    uid: 7,
    launchAgentsDir,
    runner,
    env: {},
  });
  const result = await controller.install({
    nodePath: '/opt/node',
    entryPath: '/opt/e',
    workingDirectory: '/opt',
    logsDir: '/logs',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'access_denied');
  const commands = calls.map((call) => call.args.join(' '));
  assert.ok(commands.indexOf('bootout gui/7/dev.hermitai.server') >= 0);
  assert.ok(
    commands.indexOf('bootout gui/7/dev.hermitai.server') <
      commands.indexOf(`bootstrap gui/7 ${path.join(launchAgentsDir, 'dev.hermitai.server.plist')}`),
  );
  assert.equal(printOk, true);
});

test('Windows service install, status, start, stop and uninstall use schtasks and clean the temp XML', async () => {
  const home = tempDir('win-home');
  const taskXmlDir = path.join(home, 'tmp');
  let deleted = false;
  let seenXml = '';
  const { runner, calls } = fakeRunner((command) => {
    const args = command.args.join(' ');
    if (command.file !== 'schtasks') throw new Error(`unexpected file ${command.file}`);
    if (args.startsWith('/Create ')) {
      const xmlPath = command.args[command.args.indexOf('/XML') + 1]!;
      seenXml = readFileSync(xmlPath, 'utf8');
      deleted = false;
      return ok();
    }
    if (args.startsWith('/Query ')) {
      if (deleted) return fail('ERROR: The system cannot find the file specified.');
      return ok('Scheduled Task State: Enabled\nStatus: Running\nLast Run Result: 0\n');
    }
    if (args.startsWith('/Run ')) return ok();
    if (args.startsWith('/End ')) return ok();
    if (args.startsWith('/Delete ')) {
      deleted = true;
      return ok();
    }
    return fail('unexpected schtasks command');
  });
  const controller = createServiceController({
    platform: 'win32',
    home,
    defaultHome: home,
    taskXmlDir,
    runner,
    env: {},
  });
  assert.equal(controller.kind, 'schtasks');
  assert.equal(controller.label, 'Hermit Server');
  assert.equal(controller.definitionPath, null);

  const install = await controller.install({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    entryPath: 'C:\\Hermit\\server\\src\\index.ts',
    workingDirectory: 'C:\\Hermit\\server',
    userId: 'DOMAIN\\user',
  });
  assert.equal(install.ok, true, JSON.stringify(install));
  assert.equal(install.status?.state, 'installed_enabled');
  assert.equal(install.status?.running, true);
  assert.match(seenXml, /<Hidden>false<\/Hidden>/);
  assert.match(seenXml, /<LogonTrigger>/);
  assert.deepEqual(
    calls.slice(0, 2).map((call) => call.file),
    ['schtasks', 'schtasks'],
  );
  assert.ok(calls[0]?.args.includes('/F'));
  assert.ok(calls[0]?.args.includes('/XML'));

  const started = await controller.startService();
  assert.equal(started.ok, true);
  assert.equal(started.status?.running, true);
  assert.ok(calls.some((call) => call.args.join(' ') === '/Run /TN Hermit Server'));
  const stopped = await controller.stopService();
  assert.equal(stopped.ok, true);
  assert.ok(calls.some((call) => call.args.join(' ') === '/End /TN Hermit Server'));
  const uninstalled = await controller.uninstall();
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.status?.state, 'not_installed');
  assert.ok(calls.some((call) => call.args.join(' ') === '/Delete /TN Hermit Server /F'));
});

test('Windows service falls back to PowerShell registration and maps missing/access errors', async () => {
  const home = tempDir('win-fallback');
  const taskXmlDir = path.join(home, 'tmp');
  const { runner, calls } = fakeRunner((command) => {
    if (command.file === 'schtasks') {
      const args = command.args.join(' ');
      if (args.startsWith('/Create ')) return fail('', 'ENOENT');
      if (args.startsWith('/Query ')) return fail('', 'ENOENT');
      return fail('unexpected schtasks');
    }
    if (command.file === 'powershell.exe') {
      assert.match(command.args.join(' '), /Register-ScheduledTask/);
      return ok();
    }
    throw new Error(`unexpected file ${command.file}`);
  });
  const controller = createServiceController({
    platform: 'win32',
    home,
    defaultHome: home,
    taskXmlDir,
    runner,
    env: {},
  });
  const status = await controller.status();
  assert.equal(status.state, 'unsupported');
  assert.equal(status.reason, 'no_schtasks');

  const install = await controller.install({
    nodePath: 'C:\\node.exe',
    entryPath: 'C:\\Hermit\\server\\src\\index.ts',
    workingDirectory: 'C:\\Hermit\\server',
  });
  assert.equal(install.ok, true, JSON.stringify(install));
  assert.ok(calls.some((call) => call.file === 'powershell.exe'));

  const denied = createServiceController({
    platform: 'win32',
    home,
    defaultHome: home,
    taskXmlDir,
    runner: async () => fail('Access is denied'),
    env: {},
  });
  assert.equal((await denied.status()).reason, 'access_denied');
});

test('service controllers expose name, definition path and manager pid', async () => {
  const home = tempDir('darwin-pid');
  const launchAgentsDir = path.join(home, 'LaunchAgents');
  let plistPresent = false;
  const { runner } = fakeRunner((command) => {
    const args = command.args.join(' ');
    if (args === 'version') return ok();
    if (args.startsWith('print '))
      return plistPresent ? ok('state = running\npid = 456\nlast exit code = 0\n') : fail('no');
    if (args.startsWith('bootstrap ')) {
      plistPresent = true;
      return ok();
    }
    return ok();
  });
  const controller = createServiceController({
    platform: 'darwin',
    home,
    defaultHome: home,
    uid: 501,
    launchAgentsDir,
    runner,
    env: {},
  });
  assert.equal(controller.name, 'dev.hermitai.server');
  assert.equal(controller.serviceFilePath(), path.join(launchAgentsDir, 'dev.hermitai.server.plist'));
  const installed = await controller.install({
    nodePath: '/node',
    entryPath: '/entry',
    workingDirectory: '/work',
  });
  assert.equal(installed.status?.managedRunning, true);
  assert.equal(installed.status?.pid, 456);
  assert.equal(controller.serviceFilePath(), path.join(launchAgentsDir, 'dev.hermitai.server.plist'));
});

test('linux status reads MainPID through systemctl show and reports unavailable on timeout', async () => {
  const home = tempDir('linux-pid');
  const systemdUserDir = path.join(home, 'systemd-user');
  const { runner, calls } = fakeRunner((command) => {
    const args = command.args.join(' ');
    if (args.includes('show-environment')) return ok();
    if (args.includes('is-enabled')) return ok('enabled\n');
    if (args.includes('is-active')) return ok('active\n');
    if (args.includes('--property=MainPID')) return ok('9876\n');
    return ok();
  });
  const controller = createServiceController({
    platform: 'linux',
    home,
    defaultHome: home,
    systemdUserDir,
    runner,
    env: {},
  });
  await controller.install({
    nodePath: '/node',
    entryPath: '/entry',
    workingDirectory: '/work',
  });
  const status = await controller.status();
  assert.equal(status.state, 'installed_enabled');
  assert.equal(status.managedRunning, true);
  assert.equal(status.pid, 9876);
  assert.ok(calls.some((call) => call.args.join(' ') === '--user show hermit.service --property=MainPID --value'));
  assert.equal(controller.name, 'hermit.service');
  assert.equal(controller.serviceFilePath(), path.join(systemdUserDir, 'hermit.service'));

  const timedOut = createServiceController({
    platform: 'darwin',
    home,
    defaultHome: home,
    uid: 1,
    launchAgentsDir: path.join(home, 'LaunchAgents'),
    runner: async () => fail('killed', 'ETIMEDOUT'),
    env: {},
  });
  const unavailable = await timedOut.status();
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.reason, 'probe_timeout');
  const failedInstall = await timedOut.install();
  assert.equal(failedInstall.ok, false);
  assert.equal(failedInstall.reason, 'probe_timeout');
});

test('launch agent directory can be isolated through the environment override', () => {
  const home = tempDir('darwin-env');
  const override = path.join(home, 'isolated-agents');
  const controller = createServiceController({
    platform: 'darwin',
    home,
    defaultHome: home,
    uid: 1,
    env: { HERMIT_SERVICE_LAUNCH_AGENTS_DIR: override },
    runner: async () => ok(),
  });
  assert.equal(controller.serviceFilePath(), path.join(override, 'dev.hermitai.server.plist'));
});

test('windows install removes the temporary task XML when registration fails', async () => {
  const home = tempDir('win-cleanup');
  const taskXmlDir = path.join(home, 'tmp');
  let tempPath = '';
  const { runner } = fakeRunner((command) => {
    if (command.args.includes('/Create')) {
      tempPath = command.args[command.args.indexOf('/XML') + 1] ?? '';
      return fail('Access is denied');
    }
    if (command.file === 'powershell.exe') return fail('Access is denied');
    return fail('Access is denied');
  });
  const controller = createServiceController({
    platform: 'win32',
    home,
    defaultHome: home,
    taskXmlDir,
    runner,
    env: {},
  });
  const result = await controller.install({
    nodePath: 'C:\\node.exe',
    entryPath: 'C:\\Hermit\\server\\src\\index.ts',
    workingDirectory: 'C:\\Hermit\\server',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'access_denied');
  assert.notEqual(tempPath, '');
  assert.equal(existsSync(tempPath), false);
});
