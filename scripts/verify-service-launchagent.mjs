#!/usr/bin/env node
/**
 * Real macOS LaunchAgent isolation verification for the portable runtime CLI.
 *
 * Only runs when `--real-service` is passed (opt-in) on macOS. Uses an isolated
 * ASCII home under a temporary directory, so the service label carries the
 * home hash suffix (e.g. dev.hermitai.server.<8hex>) and never touches the
 * official `dev.hermitai.server` job. Writes the LaunchAgent plist into a
 * temporary HERMIT_SERVICE_LAUNCH_AGENTS_DIR under the same temp root, never
 * into ~/Library/LaunchAgents.
 *
 * Flow: install runtime -> shell start -> handover-deferred service install
 * (running server untouched, owner bytes unchanged) -> explicit stop -> start
 * via service -> kill -9 + launchd restart (ThrottleInterval 10s) -> explicit
 * stop stays stopped -> start recovers -> uninstall stops service, removes
 * plist and launchctl print no longer finds the job -> cleanup assertions.
 *
 * Usage:
 *   node scripts/verify-service-launchagent.mjs --real-service [--keep-temp]
 *     [--evidence-dir <dir>]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeKeyFor, stageManifest } from '../packages/runtime/src/manifest.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const serverRoot = path.join(repoRoot, 'server');
const cliEntry = path.join(serverRoot, 'src', 'cli', 'index.ts');
const fakeClaudeCli = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');
const TEST_VERSION = '0.2.2';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function argValue(argv, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length);
    if (argv[i] === `--${name}`) return argv[i + 1] ?? null;
  }
  return null;
}

function usage() {
  return `[runtime:verify-service] 真实 macOS LaunchAgent 隔离验收（必须显式 --real-service）

用法：node scripts/verify-service-launchagent.mjs --real-service [options]

选项：
  --real-service            显式允许写入临时 LaunchAgent 目录并调用真实 launchctl（默认拒绝）
  --keep-temp               保留临时目录便于排查（默认清理；无论如何都会 bootout 并删除 plist）
  --evidence-dir <dir>      证据目录（默认主工作区 artifacts/portable-runtime/real-launchagent-<runId>/）
  --help                    显示帮助

只使用带 hash 后缀的隔离 label 与临时 launch-agent 目录；不触碰正式 dev.hermitai.server。
`;
}

function parseArgs(argv) {
  const knownFlags = new Set(['--real-service', '--keep-temp', '--help', '-h']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) continue;
    const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (knownFlags.has(name)) continue;
    if (name === '--evidence-dir') {
      if (!token.includes('=')) i += 1;
      continue;
    }
    return { ok: false, message: `未知参数：${name}` };
  }
  return {
    ok: true,
    realService: argv.includes('--real-service'),
    keepTemp: argv.includes('--keep-temp'),
    help: argv.includes('--help') || argv.includes('-h'),
    evidenceArg: argValue(argv, 'evidence-dir'),
  };
}

function resolveEvidenceRoot(arg) {
  if (arg) return path.resolve(arg);
  if (process.env.HERMIT_ACCEPTANCE_EVIDENCE_DIR) return path.resolve(process.env.HERMIT_ACCEPTANCE_EVIDENCE_DIR);
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (git.status === 0) {
    const mainRoot = path.dirname(git.stdout.trim());
    if (existsSync(path.join(mainRoot, 'package.json'))) {
      return path.join(mainRoot, 'artifacts', 'portable-runtime');
    }
  }
  return path.join(repoRoot, 'artifacts', 'portable-runtime');
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function writeStageSums(root) {
  const lines = [];
  const walk = (dir, relativeDir) => {
    for (const name of readdirSync(dir).sort()) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (!relativeDir && name === 'SHA256SUMS') continue;
      const full = path.join(dir, name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full, relative);
      } else if (stats.isFile()) {
        lines.push(`${sha256File(full)}  ${relative}`);
      }
    }
  };
  walk(root, '');
  lines.sort();
  writeFileSync(path.join(root, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}

function isAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function freePort() {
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

async function waitFor(fn, timeoutMs, label, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${label}，${timeoutMs}ms）${lastError ? `：${lastError.message}` : ''}`);
}

function buildStage(root) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  cpSync(path.join(serverRoot, 'src'), path.join(root, 'server', 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'server', 'package.json'),
    `${JSON.stringify({ name: '@hermit/server', version: TEST_VERSION, type: 'module', private: true })}\n`,
  );
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><title>Hermit</title>\n');
  mkdirSync(path.join(root, 'node', 'bin'), { recursive: true });
  symlinkSync(process.execPath, path.join(root, 'node', 'bin', 'node'));
  const nodeKey = nodeKeyFor(process.version.replace(/^v/, ''), process.platform, process.arch);
  const nodeVersion = process.version.replace(/^v/, '');
  writeFileSync(
    path.join(root, 'node', '.hermit-node.json'),
    `${JSON.stringify({ format: 1, nodeKey, nodeVersion, platform: process.platform, arch: process.arch })}\n`,
  );
  writeFileSync(path.join(root, 'VERSION'), `${TEST_VERSION}\n`);
  const manifest = stageManifest({
    stageRoot: root,
    targetPlatform: process.platform,
    targetArch: process.arch,
    version: TEST_VERSION,
    builtAt: new Date().toISOString(),
  });
  writeFileSync(path.join(root, '.hermit-stage.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeStageSums(root);
  return manifest;
}

function prepareCliHome(home, depsKey) {
  const depsDir = path.join(home, 'runtime', 'deps', depsKey);
  mkdirSync(depsDir, { recursive: true });
  symlinkSync(path.join(serverRoot, 'node_modules'), path.join(depsDir, 'node_modules'), 'dir');
  writeFileSync(path.join(depsDir, '.hermit-deps.json'), `${JSON.stringify({ format: 1, depsKey })}\n`);
  mkdirSync(path.join(home, 'claude'), { recursive: true });
  mkdirSync(path.join(home, 'codex'), { recursive: true });
  mkdirSync(path.join(home, 'logs'), { recursive: true });
}

function cliEnv(home, port, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_')) delete env[key];
    if (
      ['CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PORT', 'HOST', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS'].includes(
        key,
      )
    ) {
      delete env[key];
    }
  }
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  env.CODEX_HOME = path.join(home, 'codex');
  env.CLAUDE_BIN = fakeClaudeCli;
  env.HERMIT_LOG_LEVEL = 'info';
  return { ...env, ...extra };
}

function parseJson(stdout) {
  const lines = String(stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* ignore non-json output */
    }
  }
  return null;
}

function run(command, args, { env, cwd = repoRoot, timeout = 120_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    exitCode: result.status,
    signal: result.signal,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    json: parseJson(result.stdout),
  };
}

function readLogEvents(home) {
  const file = path.join(home, 'logs', 'desktop.log');
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') events.push(value);
    } catch {
      /* ignore malformed line */
    }
  }
  return events;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`[runtime:verify-service] ${parsed.message}`);
    process.exit(64);
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }
  if (!parsed.realService) {
    console.error('[runtime:verify-service] 真实 LaunchAgent 验收默认关闭；请显式传入 --real-service。');
    console.error(usage());
    process.exit(64);
  }
  if (process.platform !== 'darwin') {
    console.error(`[runtime:verify-service] 仅支持 macOS 宿主，当前 ${process.platform}。`);
    console.error('Linux/Windows 的服务托管需在对应宿主用隔离 label 与隔离目录手测（见 docs/VERIFY.md）。');
    process.exit(1);
  }
  const versionCheck = spawnSync('launchctl', ['version'], { encoding: 'utf8' });
  if (versionCheck.status !== 0) {
    console.error('[runtime:verify-service] 无法访问 launchctl，终止。');
    process.exit(1);
  }

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const evidenceDir = path.join(resolveEvidenceRoot(parsed.evidenceArg), `real-launchagent-${runId}`);
  mkdirSync(evidenceDir, { recursive: true });
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'hermit-service-verify-'));
  const home = path.join(tempRoot, 'home');
  const stageRoot = path.join(tempRoot, 'stage');
  const launchAgentsDir = path.join(tempRoot, 'LaunchAgents');
  mkdirSync(launchAgentsDir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true });
  const port = await freePort();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const label = `dev.hermitai.server.${createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 8)}`;
  const defaultLabel = 'dev.hermitai.server';
  const formalPlist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${defaultLabel}.plist`);
  const plistPath = path.join(launchAgentsDir, `${label}.plist`);
  const wrapper = path.join(home, 'runtime', 'bin', 'hermit');
  const env = cliEnv(home, port, { HERMIT_SERVICE_LAUNCH_AGENTS_DIR: launchAgentsDir });

  const checks = [];
  const trackedPids = new Set();
  const evidence = {
    ok: false,
    runId,
    startedAt: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.version, osRelease: os.release() },
    isolation: {
      label,
      isolatedHome: '<SERVICE_HOME>',
      isolatedLaunchAgentsDir: '<TEMP>/LaunchAgents',
      formalLabelUntouched: defaultLabel,
      formalPlistExistedBefore: existsSync(formalPlist),
      formalPlistMtimeBefore: existsSync(formalPlist) ? statSync(formalPlist).mtimeMs : null,
      launchctlBootstrapTarget: 'isolated temp plist path',
    },
    checks,
  };
  const record = (name, condition, details = {}) => {
    const entry = { name, ok: Boolean(condition), ...details };
    checks.push(entry);
    if (!condition) {
      throw new Error(`检查失败：${name}${Object.keys(details).length ? ` ${JSON.stringify(details)}` : ''}`);
    }
  };
  const cli = (args, options = {}) =>
    run(wrapper, ['--home', home, '--port', String(port), ...args], {
      env,
      cwd: tempRoot,
      timeout: options.timeout ?? 120_000,
    });
  const launchctlPrint = (targetLabel = label) =>
    spawnSync('launchctl', ['print', `gui/${uid}/${targetLabel}`], { encoding: 'utf8' });
  const readToken = () => {
    const file = path.join(home, 'token');
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
  };
  const probeHealth = async () => {
    const token = readToken();
    tokenValue = token;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return null;
      const body = await response.json();
      return body && body.app === 'hermit' ? body : null;
    } catch {
      return null;
    }
  };
  const waitHealth = (predicate, timeoutMs, labelText) =>
    waitFor(
      async () => {
        const health = await probeHealth();
        return health && (!predicate || predicate(health)) ? health : false;
      },
      timeoutMs,
      labelText,
    );
  const waitDown = (timeoutMs, labelText) => waitFor(async () => !(await probeHealth()), timeoutMs, labelText);
  const snapshotOwnerFiles = () => ({
    serverJson: existsSync(path.join(home, 'server.json')) ? sha256File(path.join(home, 'server.json')) : null,
    token: existsSync(path.join(home, 'token')) ? sha256File(path.join(home, 'token')) : null,
  });

  let cleanupResult = null;
  let tokenValue = null;
  try {
    const stageManifest = buildStage(stageRoot);
    prepareCliHome(home, stageManifest.depsKey);
    const install = run(
      process.execPath,
      ['--import', 'tsx', cliEntry, '--home', home, '--port', String(port), 'install', stageRoot, '--json'],
      { env, cwd: serverRoot, timeout: 180_000 },
    );
    record('CLI install runtime succeeds', install.exitCode === 0 && install.json?.ok === true, {
      exitCode: install.exitCode,
      code: install.json?.code,
      stderrTail: install.exitCode === 0 ? undefined : install.stderr.slice(-500),
    });
    evidence.stage = { version: TEST_VERSION, buildKey: stageManifest.buildKey, depsKey: stageManifest.depsKey };

    const statusBefore = cli(['service', 'status', '--json']);
    record(
      'service status before install is not_installed with hashed label',
      statusBefore.exitCode === 0 &&
        statusBefore.json?.ok === true &&
        statusBefore.json?.state === 'not_installed' &&
        statusBefore.json?.kind === 'launchd' &&
        statusBefore.json?.label === label &&
        label !== defaultLabel,
      { json: statusBefore.json },
    );
    evidence.statusBefore = statusBefore.json;
    record('formal dev.hermitai.server label untouched', !existsSync(plistPath) || label !== defaultLabel, {
      hashedLabel: label,
    });

    // 1) Start manually (detached shell server) so service install must defer handover.
    const shellStart = cli(['start', '--json'], { timeout: 90_000 });
    record(
      'shell start before service install runs detached server',
      shellStart.exitCode === 0 &&
        shellStart.json?.ok === true &&
        shellStart.json?.managedBy === 'shell' &&
        shellStart.json?.serviceManaged === false,
      { json: shellStart.json, exitCode: shellStart.exitCode, stderrTail: shellStart.stderr.slice(-500) },
    );
    const shellPid = shellStart.json?.pid;
    if (typeof shellPid === 'number') trackedPids.add(shellPid);
    const shellHealth = await waitHealth((h) => h.pid === shellPid, 30_000, 'shell server health');
    await sleep(800);
    const ownerBefore = snapshotOwnerFiles();
    record('owner files exist before handover install', ownerBefore.serverJson !== null && ownerBefore.token !== null, {
      ownerBefore,
    });
    const token = readToken();

    // 2) Install service while the shell server is running: handover must defer without interruption.
    const serviceInstall = cli(['service', 'install', '--json']);
    record(
      'service install while server running succeeds with deferred handover',
      serviceInstall.exitCode === 0 &&
        serviceInstall.json?.ok === true &&
        serviceInstall.json?.action === 'install' &&
        serviceInstall.json?.state === 'installed_enabled' &&
        serviceInstall.json?.kind === 'launchd' &&
        serviceInstall.json?.label === label &&
        serviceInstall.json?.serverRunning === true &&
        serviceInstall.json?.changed === true &&
        serviceInstall.json?.handoverDeferred === true,
      { json: serviceInstall.json, exitCode: serviceInstall.exitCode, stderrTail: serviceInstall.stderr.slice(-500) },
    );
    evidence.serviceInstallHandover = serviceInstall.json;
    record(
      'isolated launch agent plist exists with mode 0600',
      existsSync(plistPath) && (statSync(plistPath).mode & 0o777) === 0o600,
      {
        mode: existsSync(plistPath) ? statSync(plistPath).mode & 0o777 : null,
      },
    );
    const plistText = readFileSync(plistPath, 'utf8');
    record(
      'plist carries stable paths, service env, isolated config dirs and no token',
      plistText.includes(label) &&
        plistText.includes('HERMIT_SERVICE_MANAGED') &&
        plistText.includes(path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts')) &&
        plistText.includes(path.join(home, 'runtime', 'node', 'current', 'bin', 'node')) &&
        plistText.includes(path.join(home, 'logs', 'service.out.log')) &&
        plistText.includes(path.join(home, 'claude')) &&
        plistText.includes(path.join(home, 'codex')) &&
        plistText.includes('<integer>10</integer>') &&
        plistText.includes('<false/>') &&
        token &&
        !plistText.includes(token),
      { label },
    );
    evidence.plist = {
      mode: statSync(plistPath).mode & 0o777,
      containsServiceManaged: plistText.includes('HERMIT_SERVICE_MANAGED'),
      containsToken: Boolean(token && plistText.includes(token)),
      containsThrottleInterval10: plistText.includes('<integer>10</integer>'),
    };

    // Wait for the run-at-load busy guard to exit 0 so launchd reports loaded/idle.
    const idlePrint = await waitFor(
      () => {
        const result = launchctlPrint();
        const text = `${result.stdout}\n${result.stderr}`;
        if (result.status !== 0) return false;
        if (/curprocstate = running|state = running/.test(text) || /\n\s*pid = \d+/.test(text)) return false;
        return { status: result.status, text };
      },
      20_000,
      'launchd job idle after busy guard',
      300,
    );
    const healthAfterInstall = await probeHealth();
    const ownerAfterInstall = snapshotOwnerFiles();
    record(
      'running shell server stays alive and owner bytes unchanged after service install',
      healthAfterInstall?.pid === shellPid &&
        healthAfterInstall?.bootId === shellHealth.bootId &&
        isAlive(shellPid) &&
        ownerAfterInstall.serverJson === ownerBefore.serverJson &&
        ownerAfterInstall.token === ownerBefore.token,
      { shellPid, bootIdSame: healthAfterInstall?.bootId === shellHealth.bootId, ownerAfterInstall },
    );
    const handoverEvents = readLogEvents(home);
    record(
      'handover logs deferred and installed events with no home or token',
      handoverEvents.some((e) => e.msg === 'service_handover_deferred' && e.data?.reason === 'server_running') &&
        handoverEvents.some((e) => e.msg === 'service_installed' && e.data?.handover === 'deferred') &&
        handoverEvents.every((e) => {
          if (!String(e.msg ?? '').startsWith('service_')) return true;
          const serialized = JSON.stringify(e.data ?? {});
          return (
            !serialized.includes(home) && !serialized.includes(tempRoot) && (!token || !serialized.includes(token))
          );
        }),
      { serviceEvents: handoverEvents.filter((e) => String(e.msg ?? '').startsWith('service_')).map((e) => e.msg) },
    );
    const statusHandover = cli(['service', 'status', '--json']);
    record(
      'service status reports loaded idle job and deferred handover truthfully',
      statusHandover.exitCode === 0 &&
        statusHandover.json?.state === 'installed_enabled' &&
        statusHandover.json?.managedRunning === false &&
        statusHandover.json?.serverRunning === true &&
        statusHandover.json?.serverPid === shellPid &&
        statusHandover.json?.serviceManaged === false &&
        statusHandover.json?.handoverDeferred === true &&
        statusHandover.json?.lastResult === '0',
      { json: statusHandover.json },
    );
    evidence.statusHandover = statusHandover.json;
    evidence.launchdIdleAfterHandover = {
      loaded: idlePrint.text.trim().length > 0,
      running: false,
    };

    // 3) Explicit stop while service is installed but idle: stays stopped.
    const stopShell = cli(['stop', '--json']);
    await waitDown(15_000, 'shell server stopped');
    record(
      'explicit stop while service job idle exits 0 and does not restart',
      stopShell.exitCode === 0 && stopShell.json?.ok === true && stopShell.json?.stopped === true && !isAlive(shellPid),
      { json: stopShell.json },
    );

    // 4) Start via service -> launchd launches server, managedBy service.
    const serviceStart = cli(['start', '--json'], { timeout: 90_000 });
    record(
      'start after stop launches server via system service',
      serviceStart.exitCode === 0 &&
        serviceStart.json?.ok === true &&
        serviceStart.json?.managedBy === 'service' &&
        serviceStart.json?.serviceManaged === true &&
        typeof serviceStart.json?.pid === 'number',
      { json: serviceStart.json, exitCode: serviceStart.exitCode, stderrTail: serviceStart.stderr.slice(-500) },
    );
    const managedPid1 = serviceStart.json?.pid;
    if (typeof managedPid1 === 'number') trackedPids.add(managedPid1);
    const managedHealth1 = await waitHealth((h) => h.pid === managedPid1, 30_000, 'service managed health');
    const statusManaged1 = cli(['service', 'status', '--json']);
    const printManaged1 = launchctlPrint();
    record(
      'service status and launchctl print report managed running server pid',
      statusManaged1.exitCode === 0 &&
        statusManaged1.json?.state === 'installed_enabled' &&
        statusManaged1.json?.managedRunning === true &&
        statusManaged1.json?.serverRunning === true &&
        statusManaged1.json?.serverPid === managedPid1 &&
        statusManaged1.json?.serviceManaged === true &&
        statusManaged1.json?.handoverDeferred === false &&
        printManaged1.status === 0 &&
        /state = running/.test(printManaged1.stdout) &&
        new RegExp(`\\bpid = ${managedPid1}\\b`).test(printManaged1.stdout),
      {
        status: statusManaged1.json,
        launchctlPidMatch: new RegExp(`\\bpid = ${managedPid1}\\b`).test(printManaged1.stdout),
      },
    );
    evidence.managedStart = {
      pid: managedPid1,
      bootId: managedHealth1.bootId,
      status: statusManaged1.json,
      launchctlState: 'running',
    };
    const startEvents = readLogEvents(home);
    record(
      'service managed start logs cli_start/service_start_requested/server_attach',
      startEvents.some((e) => e.msg === 'cli_start' && e.data?.managedBy === 'service') &&
        startEvents.some((e) => e.msg === 'service_start_requested' && e.data?.kind === 'launchd') &&
        startEvents.some(
          (e) => e.msg === 'server_attach' && e.data?.managedBy === 'service' && e.data?.mode === 'spawned',
        ),
      {
        startEvents: startEvents
          .filter((e) => ['cli_start', 'service_start_requested', 'server_attach'].includes(e.msg))
          .map((e) => e.msg),
      },
    );

    // 5) Crash (kill -9 only our recorded pid): launchd restarts after throttle.
    record('managed server pid alive before crash', isAlive(managedPid1));
    const crashStart = Date.now();
    process.kill(managedPid1, 'SIGKILL');
    await waitFor(() => !isAlive(managedPid1), 10_000, 'killed server exit');
    const managedHealth2 = await waitHealth((h) => h.pid !== managedPid1, 45_000, 'launchd restarted server');
    const restartElapsedMs = Date.now() - crashStart;
    if (typeof managedHealth2.pid === 'number') trackedPids.add(managedHealth2.pid);
    const managedPid2 = managedHealth2.pid;
    await sleep(500);
    const statusManaged2 = cli(['service', 'status', '--json']);
    const printManaged2 = launchctlPrint();
    record(
      'crash is followed by launchd restart with new pid and running status',
      managedPid2 !== managedPid1 &&
        isAlive(managedPid2) &&
        managedHealth2.bootId !== managedHealth1.bootId &&
        statusManaged2.exitCode === 0 &&
        statusManaged2.json?.state === 'installed_enabled' &&
        statusManaged2.json?.managedRunning === true &&
        statusManaged2.json?.serverPid === managedPid2 &&
        statusManaged2.json?.serviceManaged === true &&
        printManaged2.status === 0 &&
        /state = running/.test(printManaged2.stdout) &&
        new RegExp(`\\bpid = ${managedPid2}\\b`).test(printManaged2.stdout),
      {
        oldPid: managedPid1,
        newPid: managedPid2,
        restartElapsedMs,
        status: statusManaged2.json,
      },
    );
    evidence.crashRestart = {
      oldPid: managedPid1,
      newPid: managedPid2,
      newBootId: managedHealth2.bootId,
      restartElapsedMs,
      throttleIntervalSeconds: 10,
      status: statusManaged2.json,
    };

    // 6) Explicit stop of service-managed server: exit 0 and no restart after throttle.
    const stopManaged = cli(['stop', '--json']);
    record(
      'explicit stop of service managed server exits 0',
      stopManaged.exitCode === 0 && stopManaged.json?.ok === true && stopManaged.json?.stopped === true,
      { json: stopManaged.json, exitCode: stopManaged.exitCode },
    );
    await waitDown(15_000, 'managed server stopped');
    await waitFor(() => !isAlive(managedPid2), 10_000, 'managed pid exit');
    await sleep(12_000);
    const healthAfterStopWait = await probeHealth();
    const statusAfterStop = cli(['service', 'status', '--json']);
    const printAfterStop = launchctlPrint();
    record(
      'explicit stop keeps server stopped beyond ThrottleInterval and status reflects idle job',
      !healthAfterStopWait &&
        !isAlive(managedPid2) &&
        statusAfterStop.exitCode === 0 &&
        statusAfterStop.json?.state === 'installed_enabled' &&
        statusAfterStop.json?.managedRunning === false &&
        statusAfterStop.json?.serverRunning === false &&
        statusAfterStop.json?.serviceManaged === false &&
        statusAfterStop.json?.handoverDeferred === false &&
        printAfterStop.status === 0 &&
        !/state = running/.test(printAfterStop.stdout),
      { statusAfterStop: statusAfterStop.json },
    );
    evidence.explicitStop = {
      waitedBeyondThrottleMs: 12_000,
      status: statusAfterStop.json,
      launchctlRunning: /state = running/.test(printAfterStop.stdout),
    };

    // 7) Start recovers via service again.
    const recoveryStart = cli(['start', '--json'], { timeout: 90_000 });
    record(
      'start after explicit stop recovers service managed server',
      recoveryStart.exitCode === 0 &&
        recoveryStart.json?.ok === true &&
        recoveryStart.json?.managedBy === 'service' &&
        recoveryStart.json?.serviceManaged === true &&
        typeof recoveryStart.json?.pid === 'number' &&
        recoveryStart.json.pid !== managedPid1 &&
        recoveryStart.json.pid !== managedPid2,
      { json: recoveryStart.json, exitCode: recoveryStart.exitCode, stderrTail: recoveryStart.stderr.slice(-500) },
    );
    const managedPid3 = recoveryStart.json?.pid;
    if (typeof managedPid3 === 'number') trackedPids.add(managedPid3);
    await waitHealth((h) => h.pid === managedPid3, 30_000, 'recovered service server health');
    const statusRecovered = cli(['service', 'status', '--json']);
    const printRecovered = launchctlPrint();
    record(
      'recovered service server matches launchctl pid and status',
      statusRecovered.exitCode === 0 &&
        statusRecovered.json?.managedRunning === true &&
        statusRecovered.json?.serverPid === managedPid3 &&
        statusRecovered.json?.serviceManaged === true &&
        printRecovered.status === 0 &&
        new RegExp(`\\bpid = ${managedPid3}\\b`).test(printRecovered.stdout),
      { statusRecovered: statusRecovered.json },
    );
    evidence.recoveryStart = { pid: managedPid3, status: statusRecovered.json };

    // 8) Uninstall while managed: stops the server, removes plist and launchd job.
    const serviceUninstall = cli(['service', 'uninstall', '--json']);
    record(
      'service uninstall stops managed server and removes plist/job',
      serviceUninstall.exitCode === 0 &&
        serviceUninstall.json?.ok === true &&
        serviceUninstall.json?.action === 'uninstall' &&
        serviceUninstall.json?.state === 'not_installed' &&
        serviceUninstall.json?.kind === 'launchd' &&
        serviceUninstall.json?.label === label &&
        serviceUninstall.json?.changed === true &&
        serviceUninstall.json?.managedRunning === false &&
        serviceUninstall.json?.serviceStopped === true &&
        !existsSync(plistPath),
      { json: serviceUninstall.json, exitCode: serviceUninstall.exitCode, plistExists: existsSync(plistPath) },
    );
    await waitDown(15_000, 'server stopped by uninstall');
    await waitFor(() => !isAlive(managedPid3), 10_000, 'managed pid exit after uninstall');
    const printAfterUninstall = launchctlPrint();
    const printAfterUninstallText = `${printAfterUninstall.stdout}\n${printAfterUninstall.stderr}`;
    const statusAfterUninstall = cli(['service', 'status', '--json']);
    record(
      'after uninstall launchctl print cannot find job and status is not_installed',
      printAfterUninstall.status !== 0 &&
        /could not find service|not find service|no such process/i.test(printAfterUninstallText) &&
        !existsSync(plistPath) &&
        readdirSync(launchAgentsDir).filter((name) => name.endsWith('.plist')).length === 0 &&
        statusAfterUninstall.exitCode === 0 &&
        statusAfterUninstall.json?.state === 'not_installed' &&
        statusAfterUninstall.json?.managedRunning === false &&
        statusAfterUninstall.json?.serverRunning === false,
      {
        printExitCode: printAfterUninstall.status,
        printMessage: printAfterUninstallText.trim().slice(0, 200),
        status: statusAfterUninstall.json,
      },
    );
    evidence.uninstall = {
      status: serviceUninstall.json,
      launchctlPrintExitCode: printAfterUninstall.status,
      launchctlPrintNotFound: /could not find service|not find service|no such process/i.test(printAfterUninstallText),
      plistExistsAfter: existsSync(plistPath),
      statusAfterUninstall: statusAfterUninstall.json,
    };
    const uninstallEvents = readLogEvents(home);
    record(
      'uninstall logs service_uninstalled with stopped=true',
      uninstallEvents.some((e) => e.msg === 'service_uninstalled' && e.data?.stopped === true),
      { events: uninstallEvents.filter((e) => String(e.msg ?? '').startsWith('service_')).map((e) => e.msg) },
    );

    const formalAfter = existsSync(formalPlist);
    const formalMtimeAfter = formalAfter ? statSync(formalPlist).mtimeMs : null;
    record(
      'formal dev.hermitai.server label and plist untouched',
      formalAfter === evidence.isolation.formalPlistExistedBefore &&
        formalMtimeAfter === evidence.isolation.formalPlistMtimeBefore &&
        !existsSync(plistPath),
      { formalAfter, label },
    );
    evidence.ok = true;
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
  } finally {
    // Always clean the hashed launchd job and temp artifacts, even on failure.
    const bootout = spawnSync('launchctl', ['bootout', `gui/${uid}/${label}`], { encoding: 'utf8' });
    try {
      rmSync(plistPath, { force: true });
    } catch {
      /* best effort */
    }
    const printAfterCleanup = launchctlPrint();
    for (const pid of trackedPids) {
      if (isAlive(pid)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
      }
    }
    await sleep(500);
    for (const pid of trackedPids) {
      if (isAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
    const formalAfterCleanup = existsSync(formalPlist);
    const formalMtimeAfterCleanup = formalAfterCleanup ? statSync(formalPlist).mtimeMs : null;
    const leftoverPids = [...trackedPids].filter(isAlive);
    cleanupResult = {
      bootoutExitCode: bootout.status,
      launchctlPrintExitCode: printAfterCleanup.status,
      launchctlPrintNotFound:
        printAfterCleanup.status !== 0 &&
        /could not find service|not find service|no such process/i.test(
          `${printAfterCleanup.stdout}\n${printAfterCleanup.stderr}`,
        ),
      plistRemoved: !existsSync(plistPath),
      ghostPlistRemoved: !existsSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`)),
      trackedPidsAliveAfterCleanup: leftoverPids,
      formalPlistUntouched:
        formalAfterCleanup === evidence.isolation.formalPlistExistedBefore &&
        formalMtimeAfterCleanup === evidence.isolation.formalPlistMtimeBefore,
      tempDirRemoved: false,
    };
    if (!parsed.keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true });
      cleanupResult.tempDirRemoved = !existsSync(tempRoot);
    }
    if (!evidence.ok) {
      try {
        writeFileSync(path.join(evidenceDir, 'report.json'), `${JSON.stringify(evidence, null, 2)}\n`);
      } catch {
        /* best effort */
      }
    }
  }

  const cleanupOk =
    cleanupResult.launchctlPrintNotFound &&
    cleanupResult.plistRemoved &&
    cleanupResult.ghostPlistRemoved &&
    cleanupResult.trackedPidsAliveAfterCleanup.length === 0 &&
    cleanupResult.formalPlistUntouched &&
    (parsed.keepTemp || cleanupResult.tempDirRemoved);
  evidence.cleanup = cleanupResult;
  if (cleanupOk && evidence.ok) {
    record('cleanup leaves no launchd job/plist or tracked process behind', true, cleanupResult);
  } else if (!evidence.ok) {
    checks.push({
      name: 'cleanup leaves no launchd job/plist or tracked process behind',
      ok: cleanupOk,
      ...cleanupResult,
    });
  } else {
    evidence.ok = false;
    evidence.error = '清理校验失败';
    checks.push({
      name: 'cleanup leaves no launchd job/plist or tracked process behind',
      ok: cleanupOk,
      ...cleanupResult,
    });
  }
  evidence.finishedAt = new Date().toISOString();

  const sanitize = (value) => {
    if (typeof value === 'string') {
      let text = value.split(home).join('<SERVICE_HOME>').split(tempRoot).join('<TEMP>');
      if (tokenValue) text = text.split(tokenValue).join('<TOKEN>');
      return text;
    }
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]));
    }
    return value;
  };
  const sanitized = sanitize(evidence);
  writeFileSync(path.join(evidenceDir, 'report.json'), `${JSON.stringify(sanitized, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        ok: evidence.ok,
        evidenceDir: sanitize(evidenceDir),
        checks: checks.length,
        cleanup: cleanupResult,
        ...(evidence.error ? { error: sanitize(evidence.error) } : {}),
      },
      null,
      2,
    ),
  );
  process.exit(evidence.ok ? 0 : 1);
}

main().catch((error) => {
  console.error(`[runtime:verify-service] 未预期错误：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
