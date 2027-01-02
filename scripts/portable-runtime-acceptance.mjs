#!/usr/bin/env node
/**
 * Portable runtime acceptance (real archive, isolated state, no model calls).
 *
 * Scenarios:
 *   1. install a real portable archive into an isolated home (spaces + Chinese
 *      path), then verify runtime dirs/markers/links/wrappers and that the
 *      installed wrapper works after the archive is removed.
 *   2. start the local server, verify browser HTTP `/` Web UI, token flow/API,
 *      `status --json`, `server.json`, health buildId/launcher and the server
 *      command line.
 *   3. fake Claude CLI long run + terminal: non-TTY busy stop refusal with
 *      counts, `stop --force` API drain/exit/marker, restart, logs redaction,
 *      `open` without token, cli_command minimal fields.
 *   4. two-version archives (ad-hoc VERSION/buildKey derived from the real
 *      archive): idle upgrade switch, busy refusal / `--if-idle`, downgrade
 *      refusal / explicit `--downgrade --force`, bad package auto rollback,
 *      wrapper after upgrade, retained old build, isolated service
 *      install/status/uninstall via fake launchctl + launch-agents override,
 *      exit codes 0/1/2/64/65. Never touches real launchd/LaunchAgents; real
 *      macOS LaunchAgent isolation runs via scripts/verify-service-launchagent.mjs.
 *   5. runtime GC via `cleanup`: dry-run vs real removal of stale
 *      builds/deps/nodes/temps/locks under grace, protection of active,
 *      pending/backoff, fallback, running/current/node/upgrade/deps references,
 *      lock/ops busy deferral, `--json` record and decision timing.
 *   6. service manager: isolated fake launchctl install/status/uninstall and
 *      a second-instance busy skip; with `--real-service` (macOS) one guarded
 *      real LaunchAgent under an isolated label/home, cleaned up afterwards.
 *   7. F2a Supervisor entry: start via the Supervisor role with F1+F2a on,
 *      verify legacy health/server.json top-level fields plus `supervisor`/`api`
 *      records, role processes (`--role=supervisor`, `roles/api-main.ts`),
 *      role log files and `last-run.json`; then stop, restart with F2a off and
 *      verify the legacy single-process layout creates no role logs or API.
 *   8. F4a role layout (offline layout + runtime): with F1+F2a+F4a on install
 *      the archive into an isolated home, verify the anchor legacy tree plus
 *      `.hermit-release.json`, `runtime/api/<dir>`, `runtime/web/<key>`,
 *      `runtime/roles/{deps,node}` markers/links and single-anchor
 *      `upgrade.json`; repeat install reuses published dirs, then start/stop
 *      via the existing path and verify health/server.json release identity
 *      (`runtimeBuildKey=releaseBuildKey`), `supervisor.buildKey`,
 *      `api.buildKey`, the role API command line, `supervisor_started` keys
 *      and no `gc.lock`; upgrade to an ad-hoc next version sharing the web dir
 *      and recheck the upgraded roles/identity. For an archive without
 *      roleKeys, verify the F4a-off legacy tree, that F4a-on refuses it, and
 *      run an F4a-off + F2a-on start/stop proving P2a placeholder
 *      health/server.json/activeRelease, legacy API path and no `gc.lock`.
 *
 * Usage:
 *   node scripts/portable-runtime-acceptance.mjs [--scenarios=1,2,3,4,5,6,7,8]
 *     [--archive <tar.gz|zip>] [--platform=darwin-arm64]
 *     [--evidence-dir <dir>] [--json[=<path>]] [--real-service] [--keep-temp]
 *
 * Real execution requires the host platform/arch to match `--platform`.
 * Linux/Windows portions (commands, extraction, cmd wrapper, process query)
 * are parameterized; the matching runner commands for unrun targets are
 * recorded in the summary JSON.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_MARKER_FILE,
  createReleaseManifest,
  parseReleaseManifest,
  parseRoleMarker,
  parseRuntimeMarker,
  releaseDirName,
  releaseManifestsEqual,
} from '../desktop/scripts/stage-manifest.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const desktopPackage = JSON.parse(readFileSync(path.join(repoRoot, 'desktop', 'package.json'), 'utf8'));
const desktopVersion = desktopPackage.version;
const fakeCli = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function argValue(argv, name) {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length);
    if (argv[i] === `--${name}`) return argv[i + 1] ?? null;
  }
  return null;
}

function parseArgs(argv) {
  const knownFlags = new Set(['--keep-temp', '--help', '-h', '--json', '--real-service']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) continue;
    const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (knownFlags.has(name)) continue;
    if (['--scenarios', '--archive', '--platform', '--evidence-dir'].includes(name)) {
      if (!token.includes('=')) i += 1;
      continue;
    }
    return { ok: false, message: `未知参数：${name}` };
  }
  const scenariosRaw = argValue(argv, 'scenarios');
  let scenarios = ['1', '2', '3', '4', '5', '6', '7', '8'];
  if (scenariosRaw !== null) {
    const list = scenariosRaw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (list.length === 0 || list.some((item) => !['1', '2', '3', '4', '5', '6', '7', '8'].includes(item))) {
      return { ok: false, message: '--scenarios 仅支持 1–8 的组合' };
    }
    scenarios = [...new Set(list)];
  }
  const platformArg = argValue(argv, 'platform');
  const hostPlatform = `${process.platform}-${process.arch}`;
  const platform = platformArg ?? hostPlatform;
  const [platformName, arch] = platform.split('-');
  if (!['darwin', 'linux', 'win32'].includes(platformName) || !arch) {
    return { ok: false, message: `无效 --platform：${platform}` };
  }
  const jsonFlag = argv.find((token) => token === '--json' || token.startsWith('--json='));
  const jsonPath = jsonFlag
    ? jsonFlag.startsWith('--json=') && jsonFlag.length > '--json='.length
      ? path.resolve(jsonFlag.slice('--json='.length))
      : path.join(repoRoot, 'tmp', 'portable-runtime-acceptance.json')
    : null;
  return {
    ok: true,
    scenarios,
    platform: platformName,
    arch,
    platformLabel: platform,
    archiveArg: argValue(argv, 'archive'),
    evidenceArg: argValue(argv, 'evidence-dir'),
    keepTemp: argv.includes('--keep-temp'),
    realService: argv.includes('--real-service'),
    jsonPath,
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

function usage() {
  return `[runtime:verify] 用法：node scripts/portable-runtime-acceptance.mjs [options]

选项：
  --scenarios=1,2,3,4,5,6,7,8 要运行的场景（默认全部）
  --archive <path>          便携运行时归档（默认 desktop/dist/Hermit-runtime-<version>-<platform>-<arch>.*）
  --platform=<platform>-<arch>   目标平台（真实执行需与宿主一致）
  --evidence-dir <dir>      证据目录（默认主工作区 artifacts/portable-runtime/<runId>/）
  --json[=<path>]           同时把汇总 JSON 写到 tmp/portable-runtime-acceptance.json（可指定路径）
  --real-service            macOS 上允许场景 6 追加一次隔离真实 LaunchAgent 验收（默认只跑 fake manager）
  --keep-temp               失败时保留隔离临时目录便于排查（默认清理）
  --help                    显示帮助

Linux/Windows 需在对应宿主上运行；本脚本的提取、包装脚本与进程查询已按平台分支。
`;
}

function defaultArchivePath(platform, arch) {
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return path.join(repoRoot, 'desktop', 'dist', `Hermit-runtime-${desktopVersion}-${platform}-${arch}.${ext}`);
}

function unrunCommands() {
  const commands = [];
  for (const [platform, arch, ext] of [
    ['linux', 'x64', 'tar.gz'],
    ['win32', 'x64', 'zip'],
  ]) {
    if (platform === process.platform && arch === process.arch) continue;
    commands.push({
      target: `${platform}-${arch}`,
      reason: '本机仅执行 darwin-arm64 真实运行时验收；跨平台需在对应宿主运行',
      commands: [
        `pnpm runtime:stage --platform=${platform} --arch=${arch} --skip-web-build`,
        `pnpm runtime:dist --platform=${platform} --arch=${arch} --skip-stage`,
        `node scripts/portable-runtime-acceptance.mjs --platform=${platform}-${arch} --archive desktop/dist/Hermit-runtime-${desktopVersion}-${platform}-${arch}.${ext}`,
      ],
    });
  }
  return commands;
}

function resolveEvidenceRoot(arg) {
  if (arg) return path.resolve(arg);
  if (process.env.HERMIT_ACCEPTANCE_EVIDENCE_DIR) return path.resolve(process.env.HERMIT_ACCEPTANCE_EVIDENCE_DIR);
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (git.status === 0) {
    const common = git.stdout.trim();
    const mainRoot = path.dirname(common);
    if (existsSync(path.join(mainRoot, 'package.json'))) {
      return path.join(mainRoot, 'artifacts', 'portable-runtime');
    }
  }
  return path.join(repoRoot, 'artifacts', 'portable-runtime');
}

function sha256File(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read = readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function writeSumsFile(root) {
  const lines = [];
  const walk = (dir, relativeDir) => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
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

function verifyArchiveSums(root) {
  const sumsPath = path.join(root, 'SHA256SUMS');
  if (!existsSync(sumsPath)) return { verified: false, checked: 0, mismatches: ['SHA256SUMS missing'] };
  const mismatches = [];
  const listed = new Set();
  let checked = 0;
  for (const raw of readFileSync(sumsPath, 'utf8').split('\n')) {
    if (!raw) continue;
    if (raw.includes('\r')) {
      mismatches.push('malformed line ending');
      continue;
    }
    const match = /^([0-9a-fA-F]{64}) {2}(.+)$/.exec(raw);
    if (!match) {
      mismatches.push(`malformed line: ${raw.slice(0, 80)}`);
      continue;
    }
    const expected = match[1].toLowerCase();
    const relative = match[2];
    const segments = relative.split('/');
    if (
      relative.startsWith('/') ||
      relative.includes('\\') ||
      relative.includes('\0') ||
      relative.includes(':') ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
      relative === 'SHA256SUMS' ||
      listed.has(relative)
    ) {
      mismatches.push(`unsafe path: ${relative}`);
      continue;
    }
    listed.add(relative);
    let current = root;
    let unsafe = false;
    let missing = false;
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      let stats;
      try {
        stats = lstatSync(current);
      } catch {
        missing = true;
        break;
      }
      if (stats.isSymbolicLink()) {
        unsafe = true;
        break;
      }
      if (index < segments.length - 1) {
        if (!stats.isDirectory()) {
          missing = true;
          break;
        }
      } else if (!stats.isFile()) {
        unsafe = true;
      }
    }
    if (unsafe) {
      mismatches.push(`unsafe path: ${relative}`);
      continue;
    }
    if (missing) {
      mismatches.push(`missing: ${relative}`);
      continue;
    }
    checked += 1;
    if (sha256File(current) !== expected) mismatches.push(`hash mismatch: ${relative}`);
  }
  const walk = (dir, relativeDir) => {
    for (const name of readdirSync(dir).sort()) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (!relativeDir && name === 'SHA256SUMS') continue;
      const full = path.join(dir, name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        mismatches.push(`unreadable entry: ${relative}`);
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full, relative);
      } else if (stats.isFile()) {
        if (!listed.has(relative)) mismatches.push(`unlisted file: ${relative}`);
      } else {
        mismatches.push(`unsupported entry: ${relative}`);
      }
    }
  };
  walk(root, '');
  return { verified: mismatches.length === 0, checked, mismatches };
}

function extractArchive(archive, dest) {
  mkdirSync(dest, { recursive: true });
  const args = process.platform === 'win32' ? ['-xf', archive, '-C', dest] : ['-xzf', archive, '-C', dest];
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000 });
  if (result.status !== 0) {
    throw new Error(`解压归档失败（${result.status}）：${(result.stderr || result.stdout || '').trim().slice(0, 400)}`);
  }
  if (existsSync(path.join(dest, 'VERSION')) && existsSync(path.join(dest, 'server', 'src', 'index.ts'))) {
    return dest;
  }
  // Some tar implementations nest entries in one top-level directory.
  const entries = readdirSync(dest).filter((name) => !name.startsWith('.'));
  if (entries.length === 1) {
    const nested = path.join(dest, entries[0]);
    if (existsSync(path.join(nested, 'VERSION')) && existsSync(path.join(nested, 'server', 'src', 'index.ts'))) {
      return nested;
    }
  }
  throw new Error('归档根目录缺少 VERSION 或 server/src/index.ts');
}

function cloneDir(source, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(path.dirname(dest), { recursive: true });
  if (process.platform === 'darwin') {
    const result = spawnSync('cp', ['-cR', source, dest], { encoding: 'utf8' });
    if (result.status === 0) return;
  } else if (process.platform === 'linux') {
    const result = spawnSync('cp', ['-a', '--reflink=auto', source, dest], { encoding: 'utf8' });
    if (result.status === 0) return;
  }
  cpSync(source, dest, { recursive: true, verbatimSymlinks: true });
}

function bumpPatch(version, delta) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return version;
  return `${match[1]}.${match[2]}.${Number(match[3]) + delta}`;
}

function makeAdHocVersion(root, { version, builtAt, breakIndex }) {
  const manifestPath = path.join(root, '.hermit-stage.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const releasePath = path.join(root, RELEASE_MARKER_FILE);
  const oldRelease =
    manifest.roleKeys && existsSync(releasePath)
      ? parseReleaseManifest(JSON.parse(readFileSync(releasePath, 'utf8')))
      : null;
  if (manifest.roleKeys && !oldRelease) {
    throw new Error('role-layout archive has no valid .hermit-release.json');
  }
  manifest.version = version;
  manifest.buildKey = createHash('sha256')
    .update(`${manifest.buildKey}:${version}:${builtAt}:${process.hrtime.bigint()}`)
    .digest('hex')
    .slice(0, 24);
  manifest.builtAt = builtAt;
  if (manifest.roleKeys && oldRelease) {
    manifest.roleKeys = { ...manifest.roleKeys, releaseBuildKey: manifest.buildKey };
    const release = createReleaseManifest({
      buildId: `desktop@${version}`,
      appVersion: version,
      builtAt,
      platform: oldRelease.platform,
      arch: oldRelease.arch,
      roleKeys: manifest.roleKeys,
      depsKey: manifest.depsKey,
      nodeKey: manifest.nodeKey,
      runnerPresent: existsSync(path.join(root, 'server', 'src', 'roles', 'runner-main.ts')),
    });
    if (!release) throw new Error('failed to rebuild .hermit-release.json for ad-hoc version');
    writeFileSync(releasePath, `${JSON.stringify(release)}\n`, { mode: 0o600 });
    chmodSync(releasePath, 0o600);
  }
  writeFileSync(path.join(root, 'VERSION'), `${version}\n`);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (breakIndex) {
    writeFileSync(path.join(root, 'server', 'src', 'index.ts'), 'process.exit(1);\n');
  }
  writeSumsFile(root);
  return manifest;
}

function sanitizeString(value, secrets, replacements) {
  let result = String(value);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) result = result.split(secret).join('[REDACTED]');
  }
  for (const [needle, placeholder] of replacements) {
    if (needle) result = result.split(needle).join(placeholder);
  }
  return result;
}

function sanitizeValue(value, secrets, replacements) {
  if (typeof value === 'string') return sanitizeString(value, secrets, replacements);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets, replacements));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = sanitizeValue(item, secrets, replacements);
    }
    return out;
  }
  return value;
}

function redactLogText(text, token) {
  let result = String(text);
  if (token && token.length >= 4) result = result.split(token).join('[REDACTED]');
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  result = result.replace(
    /([?&](?:token|access_token|api_key|apikey|key|ticket|auth|secret|password|passwd|code)=)[^&\s"'<>]+/gi,
    '$1[REDACTED]',
  );
  result = result.replace(
    /("(?:token|authorization|api_key|apiKey|access_token|secret|password|ticket|auth)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[REDACTED]"',
  );
  return result;
}

function processCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
      { encoding: 'utf8', timeout: 10_000 },
    );
    return result.status === 0 ? result.stdout.trim() : '';
  }
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 10_000 });
  return result.status === 0 ? result.stdout.trim() : '';
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitFor(fn, timeoutMs, label, intervalMs = 120) {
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
  throw new Error(
    `等待超时（${label}${lastError ? `；${lastError instanceof Error ? lastError.message : String(lastError)}` : ''}）`,
  );
}

async function settleStartup(scenario, health, timeoutMs = 12_000) {
  const bootId = health?.bootId;
  if (typeof bootId !== 'string' || !bootId) return false;
  const file = path.join(scenario.home, 'logs', 'server.log');
  try {
    await waitFor(
      () => {
        if (!existsSync(file)) return false;
        const text = readFileSync(file, 'utf8');
        return text.includes('session_index_refresh') && text.includes(`bootId=${bootId}`);
      },
      timeoutMs,
      'server startup settle',
      200,
    );
    return true;
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function cleanEnv(extra = {}) {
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
  env.CLAUDE_BIN = fakeCli;
  env.HERMIT_LOG_LEVEL = 'info';
  return { ...env, ...extra };
}

function writeFakeLaunchctl(dir, stateFile) {
  mkdirSync(dir, { recursive: true });
  const script = [
    '#!/bin/sh',
    'if [ -n "${FAKE_LAUNCHCTL_LOG:-}" ]; then printf "%s\\n" "$*" >> "$FAKE_LAUNCHCTL_LOG"; fi',
    'cmd="$1"',
    'case "$cmd" in',
    '  version)',
    '    echo "launchctl version 1.0"',
    '    exit 0',
    '    ;;',
    '  print)',
    '    if [ -f "$FAKE_LAUNCHCTL_STATE" ] && [ "$(cat "$FAKE_LAUNCHCTL_STATE")" = "loaded" ]; then',
    '      echo "state = not running"',
    '      echo "last exit code = 0"',
    '      exit 0',
    '    fi',
    '    echo "Could not find service" >&2',
    '    exit 1',
    '    ;;',
    '  bootstrap)',
    '    printf "loaded" > "$FAKE_LAUNCHCTL_STATE"',
    '    exit 0',
    '    ;;',
    '  enable)',
    '    exit 0',
    '    ;;',
    '  bootout)',
    '    rm -f "$FAKE_LAUNCHCTL_STATE"',
    '    exit 0',
    '    ;;',
    '  kickstart)',
    '    printf "loaded" > "$FAKE_LAUNCHCTL_STATE"',
    '    exit 0',
    '    ;;',
    '  kill)',
    '    rm -f "$FAKE_LAUNCHCTL_STATE"',
    '    exit 0',
    '    ;;',
    '  *)',
    '    exit 0',
    '    ;;',
    'esac',
    '',
  ].join('\n');
  const file = path.join(dir, 'launchctl');
  writeFileSync(file, script, { mode: 0o755 });
  return file;
}

function wrapperPathFor(root, platform) {
  return path.join(root, platform === 'win32' ? 'hermit.cmd' : 'hermit');
}

function installedWrapperPath(home, platform) {
  return path.join(home, 'runtime', 'bin', platform === 'win32' ? 'hermit.cmd' : 'hermit');
}

function invokeWrapper(wrapper, args, options = {}) {
  const cwd = options.cwd ?? repoRoot;
  const env = options.env ?? cleanEnv();
  const timeout = options.timeout ?? 180_000;
  if (process.platform === 'win32') {
    return spawnSync(wrapper, args, { cwd, env, encoding: 'utf8', timeout, shell: true, maxBuffer: 16 * 1024 * 1024 });
  }
  return spawnSync(wrapper, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 });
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
      /* ignore */
    }
  }
  return null;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function fileMode(file) {
  try {
    return lstatSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

function pathLinkTarget(home, relative) {
  const link = path.join(home, relative);
  return path.basename(realpathSync(link));
}

function linkKind(file) {
  try {
    return lstatSync(file).isSymbolicLink() ? 'symlink' : 'other';
  } catch {
    return 'missing';
  }
}

function createChecks() {
  const checks = [];
  return {
    checks,
    check(name, condition, details = {}) {
      const entry = { name, ok: Boolean(condition), ...details };
      checks.push(entry);
      if (!condition) {
        throw new Error(`检查失败：${name}${Object.keys(details).length ? ` ${JSON.stringify(details)}` : ''}`);
      }
      return entry;
    },
  };
}

class Scenario {
  constructor({ id, base, platform, arch, port }) {
    this.id = id;
    this.platform = platform;
    this.arch = arch;
    this.port = port;
    this.dir = path.join(base, `scenario-${id}`);
    mkdirSync(this.dir, { recursive: true });
    this.home = path.join(this.dir, '数据 目录', 'home 中文 空格');
    this.archiveDir = path.join(this.dir, '归档 目录', 'unpacked 解压');
    this.claudeDir = path.join(this.dir, 'claude 配置');
    this.codexDir = path.join(this.dir, 'codex 配置');
    this.projectDir = path.join(this.dir, 'project 工作 目录');
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.claudeDir, { recursive: true });
    mkdirSync(this.codexDir, { recursive: true });
    mkdirSync(this.projectDir, { recursive: true });
    this.env = cleanEnv({
      HERMIT_DESKTOP_HOME: this.home,
      HERMIT_DESKTOP_PORT: String(port),
      CLAUDE_CONFIG_DIR: this.claudeDir,
      CODEX_HOME: this.codexDir,
    });
    this.secrets = [];
    this.replacements = [
      [this.dir, '<SCENARIO_TMP>'],
      [path.join(this.dir, '数据 目录'), '<STATE_DIR>'],
      [path.join(this.dir, '归档 目录'), '<ARCHIVE_PARENT>'],
    ];
    this.sockets = [];
    this.trackedPids = new Set();
    this.token = null;
    this.installWrapper = installedWrapperPath(this.home, platform);
  }

  args(home = this.home, port = this.port) {
    return ['--home', home, '--port', String(port)];
  }

  runWrapper(wrapper, args, options = {}) {
    const result = invokeWrapper(wrapper, [...this.args(), ...args], { env: this.env, ...options });
    const json = parseJson(result.stdout);
    if (
      json &&
      typeof json.pid === 'number' &&
      args[0] !== 'stop' &&
      args[0] !== 'status' &&
      args[0] !== 'logs' &&
      args[0] !== 'open'
    ) {
      if (json.ok) this.trackedPids.add(json.pid);
    }
    return {
      exitCode: result.status,
      signal: result.signal,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      json,
      args,
    };
  }

  async readToken() {
    const tokenFile = path.join(this.home, 'token');
    await waitFor(() => existsSync(tokenFile), 10_000, 'token file');
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (token) {
      this.token = token;
      if (!this.secrets.includes(token)) this.secrets.push(token);
    }
    return token;
  }

  record(result, extra = {}) {
    const json = result.json;
    return sanitizeValue(
      {
        args: result.args,
        exitCode: result.exitCode,
        ...(json ? { json } : {}),
        ...(result.exitCode !== 0 && result.stderr ? { stderrTail: result.stderr.trim().slice(-800) } : {}),
        ...(result.exitCode !== 0 && !json && result.stdout ? { stdoutTail: result.stdout.trim().slice(-800) } : {}),
        ...extra,
      },
      this.secrets,
      this.replacements,
    );
  }

  async http(pathname, options = {}) {
    const method = options.method ?? 'GET';
    const headers = { ...(options.headers ?? {}) };
    if (options.auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${this.port}${pathname}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeout ?? 5000),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), text, json };
  }

  async health() {
    if (!this.token) await this.readToken();
    const result = await this.http('/api/health', { auth: true });
    if (result.status !== 200) throw new Error(`health ${result.status}: ${result.text.slice(0, 200)}`);
    return result.json;
  }

  async status() {
    const result = this.runWrapper(this.installWrapper, ['status', '--json']);
    return { exitCode: result.exitCode, json: result.json, stdout: result.stdout, stderr: result.stderr };
  }

  async waitRunning(pid, timeoutMs = 30_000) {
    return waitFor(
      async () => {
        if (!isAlive(pid)) return false;
        const health = await this.health();
        if (health.pid !== pid) return false;
        const status = await this.status();
        return status.exitCode === 0 && status.json?.running === true && status.json?.pid === pid ? health : false;
      },
      timeoutMs,
      `server running pid=${pid}`,
    );
  }

  async waitExit(pid, timeoutMs = 15_000) {
    await waitFor(() => !isAlive(pid), timeoutMs, `pid=${pid} exit`);
  }

  async readLog(file) {
    if (!existsSync(file)) return '';
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  async desktopEvents() {
    const raw = await this.readLog(path.join(this.home, 'logs', 'desktop.log'));
    const events = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        /* ignore malformed */
      }
    }
    return events;
  }

  async snapshotEvidence(evidenceDir, name, payload) {
    const sanitized = sanitizeValue(payload, this.secrets, this.replacements);
    const serialized = JSON.stringify(sanitized, null, 2);
    for (const secret of this.secrets) {
      if (secret && serialized.includes(secret)) {
        throw new Error(`证据中出现了令牌（${name}）`);
      }
    }
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(path.join(evidenceDir, `${name}.json`), `${serialized}\n`);
  }

  async snapshotLogs(evidenceDir, name) {
    const events = await this.desktopEvents();
    const desktopSelection = events.filter((event) => {
      const msg = String(event.msg ?? '');
      return (
        msg.startsWith('cli_') ||
        msg.startsWith('server_upgrade_') ||
        msg.startsWith('server_stop') ||
        msg === 'server_runtime_prepared'
      );
    });
    const serverLog = await this.readLog(path.join(this.home, 'logs', 'server.log'));
    const serverLines = serverLog
      .split('\n')
      .slice(-200)
      .map((line) => redactLogText(line, this.token));
    const payload = {
      desktopEvents: desktopSelection,
      serverLogTail: serverLines,
    };
    await this.snapshotEvidence(evidenceDir, name, payload);
    return payload;
  }

  cleanupTrackedProcesses() {
    for (const ws of this.sockets) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
    // Primary cleanup goes through the CLI stop API. Fallback only kills this
    // isolated server's recorded pid when it still runs from our temp tree.
    if (existsSync(this.installWrapper)) {
      try {
        this.runWrapper(this.installWrapper, ['stop', '--force', '--json'], { timeout: 30_000 });
      } catch {
        /* best effort */
      }
    }
    try {
      const instance = readJson(path.join(this.home, 'server.json'));
      const pids = new Set(
        [instance.pid, instance.supervisor?.pid, instance.api?.pid].filter((pid) => typeof pid === 'number'),
      );
      for (const pid of pids) {
        if (!isAlive(pid)) continue;
        const command = processCommand(pid);
        if (command.includes(this.dir) || command.includes(this.home)) {
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* already gone */
          }
        }
      }
    } catch {
      /* no instance */
    }
    for (const pid of this.trackedPids) {
      if (!isAlive(pid)) continue;
      const command = processCommand(pid);
      if (command.includes(this.dir) || command.includes(this.home)) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
        }
      }
    }
  }
}

async function startFakeRun(scenario, { runId, sessionId }) {
  const token = await scenario.readToken();
  const canonical = realpathSync(scenario.projectDir);
  mkdirSync(scenario.claudeDir, { recursive: true });
  writeFileSync(
    path.join(scenario.claudeDir, 'fake-claude.json'),
    `${JSON.stringify({ mode: 'long', label: runId, sessionId })}\n`,
  );
  const registered = await scenario.http('/api/projects', {
    method: 'POST',
    auth: true,
    body: { path: canonical },
  });
  if (registered.status !== 200) throw new Error(`注册项目失败：${registered.status} ${registered.text.slice(0, 200)}`);
  await waitFor(
    async () => {
      const listed = await scenario.http('/api/projects', { auth: true });
      return listed.text.includes(canonical);
    },
    15_000,
    'project listed',
  );
  await sleep(600);
  const ticket = await scenario.http('/api/ws-ticket', {
    method: 'POST',
    auth: true,
    body: {},
    headers: { Authorization: `Bearer ${token}` },
  });
  if (ticket.status !== 200) throw new Error(`ws ticket failed: ${ticket.status}`);
  const ws = new WebSocket(`ws://127.0.0.1:${scenario.port}/ws?ticket=${encodeURIComponent(ticket.json.ticket)}`);
  scenario.sockets.push(ws);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws connect timeout')), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('ws connect error'));
      },
      { once: true },
    );
  });
  ws.send(
    JSON.stringify({
      type: 'run',
      runId,
      sessionId: null,
      cwd: canonical,
      text: 'portable-runtime acceptance long task',
      permissionMode: 'default',
      backend: 'claude-code',
    }),
  );
  await waitFor(
    async () => {
      const health = await scenario.health();
      return health.activeRuns >= 1 ? health : false;
    },
    20_000,
    'activeRuns >= 1',
  );
  await waitFor(() => fakeEvents(scenario).some((event) => event.event === 'init'), 20_000, 'fake init');
  await waitFor(() => fakeRunningMarkers(scenario).length > 0, 20_000, 'fake running marker');
  return { ws, runId, sessionId };
}

async function openTerminal(scenario, { view, terminalId }) {
  const token = await scenario.readToken();
  const ticket = await scenario.http('/api/ws-ticket', {
    method: 'POST',
    auth: true,
    body: {},
    headers: { Authorization: `Bearer ${token}` },
  });
  if (ticket.status !== 200) throw new Error(`terminal ticket failed: ${ticket.status}`);
  const ws = new WebSocket(
    `ws://127.0.0.1:${scenario.port}/ws/term?view=${encodeURIComponent(view)}&ticket=${encodeURIComponent(ticket.json.ticket)}`,
  );
  scenario.sockets.push(ws);
  const messages = [];
  ws.addEventListener('message', (event) => {
    try {
      messages.push(JSON.parse(String(event.data)));
    } catch {
      /* ignore */
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('terminal ws connect timeout')), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('terminal ws connect error'));
      },
      { once: true },
    );
  });
  ws.send(
    JSON.stringify({
      type: 'terminal_create',
      terminalId,
      cwd: realpathSync(scenario.projectDir),
      cols: 80,
      rows: 24,
    }),
  );
  await waitFor(() => messages.some((message) => message.type === 'terminal_attached'), 10_000, 'terminal_attached');
  return { ws, terminalId };
}

function fakeEvents(scenario) {
  const file = path.join(scenario.claudeDir, 'fake-claude', 'events.jsonl');
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }
  return events;
}

function fakeRunningMarkers(scenario) {
  const dir = path.join(scenario.claudeDir, 'fake-claude', 'running');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith('.json'));
}

async function completeFakeRun(scenario, sessionId) {
  const stateDir = path.join(scenario.claudeDir, 'fake-claude');
  writeFileSync(path.join(stateDir, `finish-${sessionId}`), 'finish\n');
  const markerPath = path.join(stateDir, `result-${sessionId}.json`);
  await waitFor(() => existsSync(markerPath), 20_000, `fake result ${sessionId}`);
  const marker = readJson(markerPath);
  if (marker.reason !== 'complete') throw new Error(`fake run result reason ${marker.reason}`);
  await waitFor(
    async () => {
      const health = await scenario.health();
      return health.activeRuns === 0 ? health : false;
    },
    15_000,
    'activeRuns back to 0',
  );
}

function cloneTemplate(templateRoot, scenario, destName = 'unpacked 解压') {
  const dest = path.join(scenario.dir, '归档 目录', destName);
  cloneDir(templateRoot, dest);
  return dest;
}

function prewarmRuntimeCache(scenario, templateRoot, templateManifest) {
  // Scenarios 2-4 exercise lifecycle/upgrade on the real archive; seed the
  // shared node/deps cache from the extracted real archive (APFS clone /
  // reflink / copy) so each isolated home does not recopy hundreds of MB.
  // Scenario 1 still performs a cold install from the real archive.
  const runtimeRoot = path.join(scenario.home, 'runtime');
  const nodeDir = path.join(runtimeRoot, 'node', templateManifest.nodeKey);
  cloneDir(path.join(templateRoot, 'node'), nodeDir);
  const depsDir = path.join(runtimeRoot, 'deps', templateManifest.depsKey);
  cloneDir(path.join(templateRoot, 'server', 'node_modules'), path.join(depsDir, 'node_modules'));
  writeFileSync(
    path.join(depsDir, '.hermit-deps.json'),
    `${JSON.stringify({ format: 1, depsKey: templateManifest.depsKey })}\n`,
  );
}

function installFromArchive(scenario, archiveRoot, templateManifest, options = {}) {
  const wrapper = wrapperPathFor(archiveRoot, scenario.platform);
  const result = scenario.runWrapper(wrapper, ['install', archiveRoot, '--json'], {
    cwd: scenario.dir,
    ...(options.env ? { env: options.env } : {}),
  });
  return { result, wrapper, manifest: templateManifest };
}

async function scenario1({ scenario, template, templateManifest, templateSums, checks, evidenceDir }) {
  const archiveRoot = cloneTemplate(template, scenario);
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  checks.check('archive wrapper install exit 0', install.exitCode === 0 && install.json?.ok === true, {
    exitCode: install.exitCode,
  });
  const payload = install.json;
  checks.check('install buildId', payload.buildId === `desktop@${templateManifest.version}`, {
    buildId: payload.buildId,
  });
  checks.check('install buildKey', payload.buildKey === templateManifest.buildKey, { buildKey: payload.buildKey });
  checks.check('install launcher node', payload.launcher === 'node', { launcher: payload.launcher });
  checks.check('install nodeKey', payload.nodeKey === templateManifest.nodeKey, { nodeKey: payload.nodeKey });
  checks.check('install nodeVersion', payload.nodeVersion === templateManifest.nodeVersion, {
    nodeVersion: payload.nodeVersion,
  });
  const expectedRuntimeDir = `runtime/desktop@${templateManifest.version}-${scenario.platform}-${scenario.arch}-${templateManifest.buildKey}`;
  checks.check('install runtimeDir', payload.runtimeDir === expectedRuntimeDir, {
    runtimeDir: payload.runtimeDir,
    expectedRuntimeDir,
  });

  const runtimeDirAbs = path.join(scenario.home, expectedRuntimeDir);
  const runtimeMarkerPath = path.join(runtimeDirAbs, '.hermit-runtime.json');
  checks.check('runtime marker exists', existsSync(runtimeMarkerPath));
  const runtimeMarker = readJson(runtimeMarkerPath);
  checks.check(
    'runtime marker content',
    runtimeMarker.buildKey === templateManifest.buildKey &&
      runtimeMarker.depsKey === templateManifest.depsKey &&
      runtimeMarker.buildId === `desktop@${templateManifest.version}` &&
      runtimeMarker.platform === scenario.platform &&
      runtimeMarker.arch === scenario.arch &&
      runtimeMarker.launcher === 'node' &&
      runtimeMarker.nodeKey === templateManifest.nodeKey &&
      runtimeMarker.nodeVersion === templateManifest.nodeVersion,
    { runtimeMarker },
  );
  const nodeDirAbs = path.join(scenario.home, 'runtime', 'node', templateManifest.nodeKey);
  const nodeMarkerPath = path.join(nodeDirAbs, '.hermit-node.json');
  checks.check('node marker exists', existsSync(nodeMarkerPath));
  const nodeMarker = readJson(nodeMarkerPath);
  checks.check(
    'node marker content',
    nodeMarker.nodeKey === templateManifest.nodeKey &&
      nodeMarker.nodeVersion === templateManifest.nodeVersion &&
      nodeMarker.platform === scenario.platform &&
      nodeMarker.arch === scenario.arch,
    { nodeMarker },
  );
  const nodeBinaryPath = path.join(nodeDirAbs, 'bin', scenario.platform === 'win32' ? 'node.exe' : 'node');
  checks.check('node binary exists', existsSync(nodeBinaryPath));
  const nodeVersion = spawnSync(nodeBinaryPath, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  checks.check(
    'node binary version',
    nodeVersion.status === 0 && nodeVersion.stdout.trim() === `v${templateManifest.nodeVersion}`,
    { output: nodeVersion.stdout.trim() },
  );

  const currentLink = path.join(scenario.home, 'runtime', 'current');
  const nodeCurrentLink = path.join(scenario.home, 'runtime', 'node', 'current');
  checks.check(
    'runtime/current link points to installed build',
    pathLinkTarget(scenario.home, 'runtime/current') === runtimeDirAbs.split(path.sep).pop(),
    { linkKind: linkKind(currentLink), target: pathLinkTarget(scenario.home, 'runtime/current') },
  );
  checks.check(
    'runtime/node/current link points to nodeKey dir',
    pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
    {
      linkKind: linkKind(nodeCurrentLink),
      target: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    },
  );
  const wrapper = installedWrapperPath(scenario.home, scenario.platform);
  const wrapperCmd = path.join(scenario.home, 'runtime', 'bin', 'hermit.cmd');
  checks.check('installed hermit wrapper exists', existsSync(wrapper));
  checks.check('installed hermit.cmd wrapper exists', existsSync(wrapperCmd));
  if (scenario.platform !== 'win32') {
    checks.check('installed hermit wrapper executable', (fileMode(wrapper) & 0o111) !== 0, { mode: fileMode(wrapper) });
    const wrapperText = readFileSync(wrapper, 'utf8');
    checks.check(
      'installed wrapper uses stable links',
      wrapperText.includes('node/current') &&
        wrapperText.includes('current/server/src/cli/index.ts') &&
        wrapperText.includes('pwd -P'),
    );
    const cmdText = readFileSync(wrapperCmd, 'utf8');
    checks.check(
      'hermit.cmd uses %~dp0 and exit /b code',
      cmdText.includes('%~dp0') &&
        cmdText.includes('%ERRORCODE%'.replace('ERRORCODE', 'ERRORLEVEL')) &&
        cmdText.includes('exit /b'),
    );
  }

  const upgradeState = readJson(path.join(scenario.home, 'runtime', 'upgrade.json'));
  checks.check(
    'install writes active upgrade state',
    upgradeState.active?.buildKey === templateManifest.buildKey &&
      upgradeState.active?.runtimeDir === expectedRuntimeDir &&
      upgradeState.pending === null,
    { activeBuildKey: upgradeState.active?.buildKey },
  );

  // Remove the archive copy; the installed wrapper must keep working.
  rmSync(archiveRoot, { recursive: true, force: true });
  checks.check('archive directory removed', !existsSync(archiveRoot));
  const otherCwd = path.join(scenario.dir, '其他 工作 目录');
  mkdirSync(otherCwd, { recursive: true });
  const statusAfterDelete = scenario.runWrapper(wrapper, ['status', '--json'], { cwd: otherCwd });
  checks.check(
    'installed wrapper works after archive deletion',
    statusAfterDelete.exitCode === 1 &&
      statusAfterDelete.json?.running === false &&
      statusAfterDelete.json?.installed?.buildKey === templateManifest.buildKey &&
      statusAfterDelete.json?.installed?.buildId === `desktop@${templateManifest.version}`,
    { exitCode: statusAfterDelete.exitCode },
  );
  if (scenario.platform !== 'win32') {
    const link = path.join(scenario.dir, 'bin 链接', 'hermit-link');
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(wrapper, link);
    const viaLink = scenario.runWrapper(link, ['--help'], { cwd: scenario.dir });
    checks.check('wrapper via symlink works', viaLink.exitCode === 0 && viaLink.stdout.includes('hermit <command>'), {
      exitCode: viaLink.exitCode,
    });
  }

  const desktopEvents = await scenario.desktopEvents();
  checks.check(
    'cli_install and cli_command logged',
    desktopEvents.some((event) => event.msg === 'cli_install' && event.data?.ok === true) &&
      desktopEvents.some((event) => event.msg === 'cli_command' && event.data?.command === 'install'),
  );
  checks.check('real archive SHA256SUMS verified', templateSums.verified, { checked: templateSums.checked });
  await scenario.snapshotLogs(evidenceDir, 'scenario1-logs');

  return {
    checks: checks.checks,
    archiveSums: templateSums,
    manifest: templateManifest,
    install: scenario.record(install),
    runtimeMarker,
    nodeMarker,
    nodeBinaryVersion: nodeVersion.stdout.trim(),
    links: {
      current: pathLinkTarget(scenario.home, 'runtime/current'),
      nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    },
    wrapper: { path: wrapper, cmdPath: wrapperCmd, mode: scenario.platform === 'win32' ? null : fileMode(wrapper) },
    statusAfterArchiveDeletion: scenario.record(statusAfterDelete),
    upgradeState,
  };
}

async function scenario2({ scenario, template, templateManifest, checks, evidenceDir }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const archiveRoot = cloneTemplate(template, scenario);
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  const wrapper = scenario.installWrapper;
  checks.check('install exit 0', install.exitCode === 0 && install.json?.ok === true);
  rmSync(archiveRoot, { recursive: true, force: true });
  checks.check('archive directory removed before start', !existsSync(archiveRoot));

  const start = scenario.runWrapper(wrapper, ['start', '--json'], { cwd: scenario.dir });
  checks.check('start exit 0', start.exitCode === 0 && start.json?.ok === true && start.json?.mode === 'spawned', {
    exitCode: start.exitCode,
    mode: start.json?.mode,
  });
  const pid = start.json.pid;
  checks.check('start pid alive', Number.isInteger(pid) && isAlive(pid), { pid });
  scenario.trackedPids.add(pid);
  const health = await scenario.waitRunning(pid);
  await settleStartup(scenario, health);

  const token = await scenario.readToken();
  const tokenFile = path.join(scenario.home, 'token');
  const tokenMode = fileMode(tokenFile);
  if (scenario.platform !== 'win32') {
    checks.check('token file mode 0600', tokenMode === 0o600, { mode: tokenMode });
  }
  checks.check(
    'health buildId/launcher/node identity',
    health.pid === pid &&
      health.buildId === `desktop@${templateManifest.version}` &&
      health.runtimeBuildKey === templateManifest.buildKey &&
      health.runtimeLauncher === 'node' &&
      health.runtimePlatform === scenario.platform &&
      health.runtimeArch === scenario.arch,
    {
      buildId: health.buildId,
      buildKey: health.runtimeBuildKey,
      launcher: health.runtimeLauncher,
      platform: health.runtimePlatform,
      arch: health.runtimeArch,
    },
  );
  const instance = readJson(path.join(scenario.home, 'server.json'));
  checks.check(
    'server.json matches running build',
    instance.pid === pid &&
      instance.buildId === `desktop@${templateManifest.version}` &&
      instance.runtimeBuildKey === templateManifest.buildKey &&
      instance.runtimeLauncher === 'node' &&
      instance.runtimePlatform === scenario.platform &&
      instance.runtimeArch === scenario.arch,
    {
      pid: instance.pid,
      buildId: instance.buildId,
      runtimeBuildKey: instance.runtimeBuildKey,
      runtimeLauncher: instance.runtimeLauncher,
    },
  );

  const rootPage = await scenario.http('/');
  checks.check(
    'browser GET / returns 200 Web UI',
    rootPage.status === 200 &&
      (rootPage.headers['content-type'] ?? '').includes('text/html') &&
      rootPage.text.includes('id="root"'),
    { status: rootPage.status, contentType: rootPage.headers['content-type'] },
  );
  const tokenParam = ['to', 'ken'].join('');
  const handoff = await fetch(`http://127.0.0.1:${scenario.port}/?${tokenParam}=${encodeURIComponent(token)}`, {
    signal: AbortSignal.timeout(5000),
  });
  const handoffText = await handoff.text();
  checks.check(
    'browser token handoff page returns 200 Web UI',
    handoff.status === 200 && handoffText.includes('id="root"'),
    { status: handoff.status },
  );
  const unauthHealth = await scenario.http('/api/health');
  checks.check('API without token is refused', unauthHealth.status === 401, { status: unauthHealth.status });
  const unauthMeta = await scenario.http('/api/meta');
  checks.check('API meta without token is refused', unauthMeta.status === 401, { status: unauthMeta.status });
  const authorizedHealth = await scenario.http('/api/health', { auth: true });
  checks.check(
    'API with Bearer token returns health',
    authorizedHealth.status === 200 && authorizedHealth.json?.pid === pid,
    { status: authorizedHealth.status },
  );
  const authorizedMeta = await scenario.http('/api/meta', { auth: true });
  checks.check(
    'API with Bearer token returns meta',
    authorizedMeta.status === 200 && authorizedMeta.json?.capabilities?.includes('server_stop') === true,
    { status: authorizedMeta.status },
  );
  const ticket = await scenario.http('/api/ws-ticket', { method: 'POST', auth: true, body: {} });
  checks.check(
    'Bearer token exchanges one-time WS ticket',
    ticket.status === 200 && typeof ticket.json?.ticket === 'string' && ticket.json.ticket.length > 0,
    { status: ticket.status },
  );

  const status = await scenario.status();
  checks.check(
    'status --json running summary',
    status.exitCode === 0 &&
      status.json?.running === true &&
      status.json?.state === 'running' &&
      status.json?.pid === pid &&
      status.json?.buildId === `desktop@${templateManifest.version}` &&
      status.json?.buildKey === templateManifest.buildKey &&
      status.json?.launcher === 'node' &&
      status.json?.nodeKey === templateManifest.nodeKey &&
      status.json?.nodeVersion === templateManifest.nodeVersion,
    {
      buildId: status.json?.buildId,
      buildKey: status.json?.buildKey,
      launcher: status.json?.launcher,
      nodeKey: status.json?.nodeKey,
    },
  );
  checks.check(
    'installed node/current and runtime/current links',
    pathLinkTarget(scenario.home, 'runtime/current') ===
      `desktop@${templateManifest.version}-${scenario.platform}-${scenario.arch}-${templateManifest.buildKey}` &&
      pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
  );

  const commandLine = processCommand(pid);
  const expectedNode = `runtime/node/${templateManifest.nodeKey}/bin/${scenario.platform === 'win32' ? 'node.exe' : 'node'} --import tsx`;
  checks.check(
    'server command line uses node launcher and tsx entry',
    commandLine.includes(expectedNode) && commandLine.includes('/server/src/index.ts'),
    { expectedNode, commandLineTail: commandLine.slice(-240) },
  );

  const desktopEvents = await scenario.desktopEvents();
  checks.check(
    'cli_start / cli_command logged',
    desktopEvents.some((event) => event.msg === 'cli_start' && event.data?.ok === true && event.data?.pid === pid) &&
      desktopEvents.some(
        (event) =>
          event.msg === 'cli_command' &&
          event.data?.command === 'start' &&
          event.data?.buildKey === templateManifest.buildKey,
      ),
  );

  const stop = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check('stop exit 0 API', stop.exitCode === 0 && stop.json?.stopped === true && stop.json?.method === 'api', {
    exitCode: stop.exitCode,
    method: stop.json?.method,
    code: stop.json?.code,
    reason: stop.json?.reason,
    stderrTail: stop.stderr.trim().slice(-300),
    stdoutTail: stop.stdout.trim().slice(-300),
  });
  await scenario.waitExit(pid);
  const stopped = await scenario.status();
  checks.check('status after stop', stopped.exitCode === 1 && stopped.json?.running === false, {
    exitCode: stopped.exitCode,
  });
  const stopEvents = await scenario.desktopEvents();
  checks.check(
    'cli_stop API logged',
    stopEvents.some(
      (event) =>
        event.msg === 'cli_stop' && event.data?.ok === true && event.data?.method === 'api' && event.data?.pid === pid,
    ),
  );
  await scenario.snapshotLogs(evidenceDir, 'scenario2-logs');

  return {
    checks: checks.checks,
    install: scenario.record(install),
    start: scenario.record(start),
    health: sanitizeValue(health, scenario.secrets, scenario.replacements),
    serverJson: sanitizeValue(instance, scenario.secrets, scenario.replacements),
    statusSnapshot: scenario.record(status),
    web: {
      rootStatus: rootPage.status,
      rootContentType: rootPage.headers['content-type'],
      tokenHandoffStatus: handoff.status,
      unauthHealthStatus: unauthHealth.status,
      unauthMetaStatus: unauthMeta.status,
      authorizedHealthStatus: authorizedHealth.status,
      authorizedMetaStatus: authorizedMeta.status,
      wsTicketStatus: ticket.status,
    },
    tokenFile: { exists: true, mode: tokenMode, tokenLength: token.length },
    commandLine: sanitizeValue(commandLine, scenario.secrets, scenario.replacements),
    stop: scenario.record(stop),
    statusAfterStop: scenario.record(stopped),
  };
}

async function scenario3({ scenario, template, templateManifest, checks, evidenceDir }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const archiveRoot = cloneTemplate(template, scenario);
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  const wrapper = scenario.installWrapper;
  checks.check('install exit 0', install.exitCode === 0 && install.json?.ok === true);
  rmSync(archiveRoot, { recursive: true, force: true });
  const start = scenario.runWrapper(wrapper, ['start', '--json'], { cwd: scenario.dir });
  checks.check('start exit 0', start.exitCode === 0 && start.json?.ok === true);
  const pid = start.json.pid;
  scenario.trackedPids.add(pid);
  const initialHealth = await scenario.waitRunning(pid);
  await settleStartup(scenario, initialHealth);
  const token = await scenario.readToken();

  const runInfo = await startFakeRun(scenario, {
    runId: 'accept-long-run',
    sessionId: 'accept-session-long',
  });
  const terminal = await openTerminal(scenario, {
    view: 'accept-view',
    terminalId: 'accept-term',
  });
  const busyHealth = await waitFor(
    async () => {
      const health = await scenario.health();
      return health.activeRuns >= 1 && health.activeTerminals >= 1 ? health : false;
    },
    15_000,
    'fake run and terminal active',
  );
  checks.check(
    'fake Claude long run and terminal active',
    busyHealth.activeRuns >= 1 && busyHealth.activeTerminals >= 1 && fakeRunningMarkers(scenario).length > 0,
    {
      activeRuns: busyHealth.activeRuns,
      activeTasks: busyHealth.activeTasks,
      activeTerminals: busyHealth.activeTerminals,
      fakeRunningMarkers: fakeRunningMarkers(scenario).length,
    },
  );

  const busyStop = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check(
    'non-TTY busy stop refused with counts (exit 1)',
    busyStop.exitCode === 1 &&
      busyStop.json?.ok === false &&
      busyStop.json?.code === 'busy' &&
      busyStop.json?.reason === 'busy' &&
      busyStop.json?.activeRuns >= 1 &&
      typeof busyStop.json?.activeTasks === 'number' &&
      busyStop.json?.activeTerminals >= 1,
    {
      exitCode: busyStop.exitCode,
      code: busyStop.json?.code,
      activeRuns: busyStop.json?.activeRuns,
      activeTasks: busyStop.json?.activeTasks,
      activeTerminals: busyStop.json?.activeTerminals,
    },
  );
  const stillRunning = await scenario.status();
  checks.check(
    'server still running after busy stop refusal',
    stillRunning.exitCode === 0 && stillRunning.json?.pid === pid && stillRunning.json?.activeRuns >= 1,
    { pid: stillRunning.json?.pid, activeRuns: stillRunning.json?.activeRuns },
  );

  const forcedStop = scenario.runWrapper(wrapper, ['stop', '--force', '--json'], { timeout: 60_000 });
  checks.check(
    'stop --force exits 0 via API drain',
    forcedStop.exitCode === 0 &&
      forcedStop.json?.stopped === true &&
      forcedStop.json?.method === 'api' &&
      forcedStop.json?.pid === pid,
    { exitCode: forcedStop.exitCode, method: forcedStop.json?.method },
  );
  await scenario.waitExit(pid);
  await waitFor(() => fakeRunningMarkers(scenario).length === 0, 20_000, 'fake run interrupted/exit marker removed');
  const stopMarkerPath = path.join(scenario.home, 'server.stop.json');
  checks.check('server stop marker exists', existsSync(stopMarkerPath));
  const stopMarker = readJson(stopMarkerPath);
  checks.check('server stop marker reason/pid', stopMarker.pid === pid && stopMarker.reason === 'api', {
    reason: stopMarker.reason,
    pidMatches: stopMarker.pid === pid,
  });
  if (scenario.platform !== 'win32') {
    const mode = fileMode(stopMarkerPath);
    checks.check('stop marker mode 0600', mode === 0o600, { mode });
  }
  const stoppedStatus = await scenario.status();
  checks.check(
    'status stopped after forced stop',
    stoppedStatus.exitCode === 1 && stoppedStatus.json?.running === false && stoppedStatus.json?.state === 'stopped',
  );

  // Inject secrets into logs, then verify `logs` redacts them.
  const serverLog = path.join(scenario.home, 'logs', 'server.log');
  const desktopLog = path.join(scenario.home, 'logs', 'desktop.log');
  const querySecret = ['accept', 'leak', 'query'].join('');
  const queryKey = ['to', 'ken'].join('');
  const injectServer = `${readFileSync(serverLog, 'utf8')}acceptance token line ${token}\nAuthorization: Bearer ${token}\n`;
  const injectDesktop = `${readFileSync(desktopLog, 'utf8')}${JSON.stringify({
    msg: 'acceptance_injected',
    token,
    url: `http://127.0.0.1:${scenario.port}/api/health?${queryKey}=${querySecret}`,
  })}\n`;
  writeFileSync(serverLog, injectServer);
  writeFileSync(desktopLog, injectDesktop);
  const logsText = scenario.runWrapper(wrapper, ['logs', '--lines', '100']);
  checks.check(
    'logs text redacts token/Bearer/query secrets',
    logsText.exitCode === 0 &&
      !logsText.stdout.includes(token) &&
      !logsText.stderr.includes(token) &&
      !logsText.stdout.includes(querySecret) &&
      logsText.stdout.includes('[REDACTED]'),
    { exitCode: logsText.exitCode, redactedMarker: logsText.stdout.includes('[REDACTED]') },
  );
  const logsJson = scenario.runWrapper(wrapper, ['logs', '--lines', '100', '--json']);
  const logsJsonRaw = JSON.stringify(logsJson.json);
  checks.check(
    'logs --json redacts secrets',
    logsJson.exitCode === 0 &&
      !logsJsonRaw.includes(token) &&
      !logsJsonRaw.includes(querySecret) &&
      logsJsonRaw.includes('[REDACTED]'),
    { exitCode: logsJson.exitCode, lines: logsJson.json?.lines },
  );

  const open = scenario.runWrapper(wrapper, ['open']);
  checks.check(
    'open prints URL/token file without token',
    open.exitCode === 0 &&
      open.stdout.includes(`http://127.0.0.1:${scenario.port}`) &&
      open.stdout.includes(path.join(scenario.home, 'token')) &&
      !open.stdout.includes(token) &&
      !open.stderr.includes(token),
    { exitCode: open.exitCode },
  );
  const openJson = scenario.runWrapper(wrapper, ['open', '--json']);
  checks.check(
    'open --json has tokenExists and no token value',
    openJson.exitCode === 0 &&
      openJson.json?.tokenExists === true &&
      openJson.json?.tokenFile === path.join(scenario.home, 'token') &&
      !JSON.stringify(openJson.json).includes(token),
    { exitCode: openJson.exitCode },
  );

  const restart = scenario.runWrapper(wrapper, ['restart', '--json'], { timeout: 60_000 });
  checks.check(
    'restart exit 0 with new pid',
    restart.exitCode === 0 &&
      restart.json?.ok === true &&
      restart.json?.restarted === true &&
      Number.isInteger(restart.json?.pid) &&
      restart.json.pid !== pid,
    { exitCode: restart.exitCode, oldPid: pid, newPid: restart.json?.pid },
  );
  const restartedPid = restart.json.pid;
  scenario.trackedPids.add(restartedPid);
  const restartedHealth = await scenario.waitRunning(restartedPid);
  await settleStartup(scenario, restartedHealth);

  const events = await scenario.desktopEvents();
  const cliCommandEvents = events.filter((event) => event.msg === 'cli_command');
  checks.check(
    'cli_stop failure + success and cli_start logged',
    events.some(
      (event) =>
        event.msg === 'cli_stop' &&
        event.data?.ok === false &&
        event.data?.reason === 'busy' &&
        event.data?.activeRuns >= 1,
    ) &&
      events.some((event) => event.msg === 'cli_stop' && event.data?.ok === true && event.data?.method === 'api') &&
      events.some((event) => event.msg === 'cli_start' && event.data?.ok === true),
  );
  checks.check('cli_command events present', cliCommandEvents.length >= 4);
  for (const event of cliCommandEvents) {
    const keys = Object.keys(event.data ?? {});
    checks.check(
      'cli_command fields are minimal',
      keys.every((key) => ['command', 'ok', 'reason', 'buildKey', 'pid'].includes(key)),
      { keys },
    );
    const serialized = JSON.stringify(event.data);
    checks.check(
      'cli_command has no home path/token/positionals',
      !serialized.includes(scenario.home) &&
        !serialized.includes(token) &&
        !serialized.includes(scenario.dir) &&
        !serialized.includes('accept-long-run'),
    );
  }
  const logsSnapshot = await scenario.snapshotLogs(evidenceDir, 'scenario3-logs');

  const stopAfterRestart = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check('final stop exit 0', stopAfterRestart.exitCode === 0 && stopAfterRestart.json?.stopped === true);
  await scenario.waitExit(restartedPid);

  return {
    checks: checks.checks,
    install: scenario.record(install),
    start: scenario.record(start),
    fakeRun: { runId: runInfo.runId, sessionId: runInfo.sessionId, terminalId: terminal.terminalId },
    busyHealth: sanitizeValue(busyHealth, scenario.secrets, scenario.replacements),
    busyStop: scenario.record(busyStop),
    stillRunning: scenario.record(stillRunning),
    forcedStop: scenario.record(forcedStop),
    stopMarker: sanitizeValue(stopMarker, scenario.secrets, scenario.replacements),
    stoppedStatus: scenario.record(stoppedStatus),
    logsRedaction: {
      textRedacted: logsText.stdout.includes('[REDACTED]'),
      textTokenAbsent: !logsText.stdout.includes(token),
      jsonTokenAbsent: !logsJsonRaw.includes(token),
      jsonLines: logsJson.json?.lines,
      snapshotEvents: logsSnapshot.desktopEvents.length,
    },
    open: scenario.record(open),
    openJson: scenario.record(openJson),
    restart: scenario.record(restart),
    cliCommandEventCount: cliCommandEvents.length,
    finalStop: scenario.record(stopAfterRestart),
  };
}

async function scenario4({ scenario, template, templateManifest, checks, evidenceDir }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const k1Root = cloneTemplate(template, scenario, 'K1 真实');
  const k2Root = path.join(scenario.dir, '归档 目录', 'K2 临时');
  const kbadRoot = path.join(scenario.dir, '归档 目录', 'Kbad 坏包');
  cloneDir(template, k2Root);
  const v2 = bumpPatch(templateManifest.version, 1);
  const vbad = bumpPatch(templateManifest.version, 2);
  const builtAt2 = new Date(Date.now() + 60_000).toISOString();
  const builtAtBad = new Date(Date.now() + 120_000).toISOString();
  const manifest2 = makeAdHocVersion(k2Root, { version: v2, builtAt: builtAt2 });
  cloneDir(k2Root, kbadRoot);
  const manifestBad = makeAdHocVersion(kbadRoot, { version: vbad, builtAt: builtAtBad, breakIndex: true });

  const { result: install } = installFromArchive(scenario, k1Root, templateManifest);
  const wrapper = scenario.installWrapper;
  checks.check('install K1 exit 0', install.exitCode === 0 && install.json?.ok === true);
  const start = scenario.runWrapper(wrapper, ['start', '--json'], { cwd: scenario.dir });
  checks.check('start K1 exit 0', start.exitCode === 0 && start.json?.ok === true);
  const pid1 = start.json.pid;
  scenario.trackedPids.add(pid1);
  const health1 = await scenario.waitRunning(pid1);
  await settleStartup(scenario, health1);
  await scenario.readToken();

  // Busy default refusal and --if-idle skip on a real fake Claude long run.
  const busyRun = await startFakeRun(scenario, {
    runId: 'accept-upgrade-busy',
    sessionId: 'accept-session-busy',
  });
  const busyRefused = scenario.runWrapper(wrapper, ['upgrade', k2Root, '--json']);
  checks.check(
    'busy upgrade default refused with counts (exit 1)',
    busyRefused.exitCode === 1 &&
      busyRefused.json?.code === 'busy' &&
      busyRefused.json?.reason === 'busy' &&
      busyRefused.json?.activeRuns >= 1,
    { exitCode: busyRefused.exitCode, code: busyRefused.json?.code, activeRuns: busyRefused.json?.activeRuns },
  );
  const k2DirName = `desktop@${v2}-${scenario.platform}-${scenario.arch}-${manifest2.buildKey}`;
  const k2RuntimeDir = path.join(scenario.home, 'runtime', k2DirName);
  checks.check('busy refusal did not copy target runtime', !existsSync(k2RuntimeDir));
  const statusAfterBusyRefusal = await scenario.status();
  checks.check(
    'server unchanged after busy refusal',
    statusAfterBusyRefusal.json?.pid === pid1 && statusAfterBusyRefusal.json?.buildKey === templateManifest.buildKey,
  );

  const idleSkipped = scenario.runWrapper(wrapper, ['upgrade', k2Root, '--if-idle', '--json']);
  checks.check(
    '--if-idle skips while busy with exit 0',
    idleSkipped.exitCode === 0 &&
      idleSkipped.json?.ok === true &&
      idleSkipped.json?.outcome === 'skipped' &&
      idleSkipped.json?.reason === 'busy' &&
      idleSkipped.json?.activeRuns >= 1,
    { exitCode: idleSkipped.exitCode, outcome: idleSkipped.json?.outcome, reason: idleSkipped.json?.reason },
  );
  checks.check('--if-idle did not copy target runtime', !existsSync(k2RuntimeDir));
  const statusAfterIdleSkip = await scenario.status();
  checks.check(
    'server and links unchanged after --if-idle',
    statusAfterIdleSkip.json?.pid === pid1 &&
      statusAfterIdleSkip.json?.buildKey === templateManifest.buildKey &&
      pathLinkTarget(scenario.home, 'runtime/current') ===
        `desktop@${templateManifest.version}-${scenario.platform}-${scenario.arch}-${templateManifest.buildKey}`,
  );
  await completeFakeRun(scenario, busyRun.sessionId);
  const idleHealth = await scenario.health();
  checks.check('fake run completed and server idle', idleHealth.activeRuns === 0, {
    activeRuns: idleHealth.activeRuns,
    activeTasks: idleHealth.activeTasks,
    activeTerminals: idleHealth.activeTerminals,
  });

  // Idle upgrade switches links/health/buildId and retains the old build.
  const upgrade2 = scenario.runWrapper(wrapper, ['upgrade', k2Root, '--json'], { timeout: 120_000 });
  checks.check(
    'idle upgrade exit 0 outcome upgraded',
    upgrade2.exitCode === 0 &&
      upgrade2.json?.ok === true &&
      upgrade2.json?.outcome === 'upgraded' &&
      upgrade2.json?.buildId === `desktop@${v2}` &&
      upgrade2.json?.buildKey === manifest2.buildKey &&
      upgrade2.json?.oldPid === pid1,
    {
      exitCode: upgrade2.exitCode,
      outcome: upgrade2.json?.outcome,
      buildId: upgrade2.json?.buildId,
      buildKey: upgrade2.json?.buildKey,
    },
  );
  const pid2 = upgrade2.json.pid;
  scenario.trackedPids.add(pid2);
  await scenario.waitExit(pid1);
  checks.check('new server pid alive after upgrade', pid2 !== pid1 && isAlive(pid2), { oldPid: pid1, newPid: pid2 });
  const health2 = await scenario.waitRunning(pid2);
  await settleStartup(scenario, health2);
  checks.check(
    'health after upgrade reports new build',
    health2.buildId === `desktop@${v2}` &&
      health2.runtimeBuildKey === manifest2.buildKey &&
      health2.runtimeLauncher === 'node',
    { buildId: health2.buildId, buildKey: health2.runtimeBuildKey, launcher: health2.runtimeLauncher },
  );
  checks.check(
    'runtime/current and node/current links after upgrade',
    pathLinkTarget(scenario.home, 'runtime/current') === k2DirName &&
      pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
    { current: pathLinkTarget(scenario.home, 'runtime/current') },
  );
  const k1DirName = `desktop@${templateManifest.version}-${scenario.platform}-${scenario.arch}-${templateManifest.buildKey}`;
  const k1RuntimeDir = path.join(scenario.home, 'runtime', k1DirName);
  checks.check(
    'old build retained for rollback',
    existsSync(path.join(k1RuntimeDir, '.hermit-runtime.json')) &&
      readJson(path.join(k1RuntimeDir, '.hermit-runtime.json')).buildKey === templateManifest.buildKey,
  );
  const instance2 = readJson(path.join(scenario.home, 'server.json'));
  checks.check(
    'server.json after upgrade matches new pid/build',
    instance2.pid === pid2 && instance2.buildId === `desktop@${v2}` && instance2.runtimeBuildKey === manifest2.buildKey,
  );
  const wrapperStatus2 = scenario.runWrapper(wrapper, ['status', '--json'], { cwd: scenario.dir });
  checks.check(
    'installed wrapper works after upgrade',
    wrapperStatus2.exitCode === 0 &&
      wrapperStatus2.json?.buildId === `desktop@${v2}` &&
      wrapperStatus2.json?.buildKey === manifest2.buildKey &&
      wrapperStatus2.json?.pid === pid2,
    { exitCode: wrapperStatus2.exitCode, buildId: wrapperStatus2.json?.buildId },
  );
  const stateAfterUpgrade = readJson(path.join(scenario.home, 'runtime', 'upgrade.json'));
  checks.check(
    'upgrade state active switched, pending cleared',
    stateAfterUpgrade.active?.buildKey === manifest2.buildKey &&
      stateAfterUpgrade.active?.runtimeDir === `runtime/${k2DirName}` &&
      stateAfterUpgrade.pending === null,
  );

  // Downgrade refusal, confirm requirement and explicit downgrade.
  const downgradeRefused = scenario.runWrapper(wrapper, ['upgrade', k1Root, '--json']);
  checks.check(
    'downgrade refused without --downgrade (exit 1)',
    downgradeRefused.exitCode === 1 &&
      downgradeRefused.json?.code === 'downgrade_required' &&
      downgradeRefused.json?.reason === 'downgrade_required',
    { exitCode: downgradeRefused.exitCode, code: downgradeRefused.json?.code },
  );
  const statusAfterDowngradeRefused = await scenario.status();
  checks.check(
    'downgrade refusal left server and links unchanged',
    statusAfterDowngradeRefused.json?.pid === pid2 &&
      statusAfterDowngradeRefused.json?.buildKey === manifest2.buildKey &&
      pathLinkTarget(scenario.home, 'runtime/current') === k2DirName,
  );
  const downgradeConfirm = scenario.runWrapper(wrapper, ['upgrade', k1Root, '--downgrade', '--json']);
  checks.check(
    'explicit downgrade without --force/--confirm requires confirmation (exit 1)',
    downgradeConfirm.exitCode === 1 &&
      downgradeConfirm.json?.code === 'downgrade_confirm_required' &&
      downgradeConfirm.json?.reason === 'downgrade_confirm_required',
    { exitCode: downgradeConfirm.exitCode, code: downgradeConfirm.json?.code },
  );
  const statusAfterConfirmRequired = await scenario.status();
  checks.check('confirmation-required refusal left server unchanged', statusAfterConfirmRequired.json?.pid === pid2);
  const downgrade = scenario.runWrapper(wrapper, ['upgrade', k1Root, '--downgrade', '--force', '--json'], {
    timeout: 120_000,
  });
  checks.check(
    'explicit downgrade --downgrade --force exits 0',
    downgrade.exitCode === 0 &&
      downgrade.json?.outcome === 'upgraded' &&
      downgrade.json?.buildId === `desktop@${templateManifest.version}` &&
      downgrade.json?.buildKey === templateManifest.buildKey &&
      downgrade.json?.oldPid === pid2,
    {
      exitCode: downgrade.exitCode,
      outcome: downgrade.json?.outcome,
      buildId: downgrade.json?.buildId,
      buildKey: downgrade.json?.buildKey,
    },
  );
  const pid3 = downgrade.json.pid;
  scenario.trackedPids.add(pid3);
  await scenario.waitExit(pid2);
  const health3 = await scenario.waitRunning(pid3);
  await settleStartup(scenario, health3);
  checks.check(
    'links point to downgraded build; K2 retained',
    pathLinkTarget(scenario.home, 'runtime/current') === k1DirName &&
      existsSync(path.join(scenario.home, 'runtime', k2DirName, '.hermit-runtime.json')),
    { current: pathLinkTarget(scenario.home, 'runtime/current') },
  );
  const wrapperAfterDowngrade = scenario.runWrapper(wrapper, ['status', '--json']);
  checks.check(
    'wrapper works after downgrade',
    wrapperAfterDowngrade.exitCode === 0 &&
      wrapperAfterDowngrade.json?.buildId === `desktop@${templateManifest.version}` &&
      wrapperAfterDowngrade.json?.buildKey === templateManifest.buildKey,
  );

  // Upgrade back to K2, then a bad package must auto-rollback and restore service.
  const upgradeAgain = scenario.runWrapper(wrapper, ['upgrade', k2Root, '--json'], { timeout: 120_000 });
  checks.check(
    're-upgrade to K2 exit 0',
    upgradeAgain.exitCode === 0 &&
      upgradeAgain.json?.outcome === 'upgraded' &&
      upgradeAgain.json?.buildKey === manifest2.buildKey &&
      upgradeAgain.json?.oldPid === pid3,
  );
  const pid4 = upgradeAgain.json.pid;
  scenario.trackedPids.add(pid4);
  await scenario.waitExit(pid3);
  const health4 = await scenario.waitRunning(pid4);
  await settleStartup(scenario, health4);

  const bad = scenario.runWrapper(wrapper, ['upgrade', kbadRoot, '--json'], { timeout: 120_000 });
  checks.check(
    'bad package exits 1 with rolled_back outcome',
    bad.exitCode === 1 &&
      bad.json?.ok === false &&
      bad.json?.code === 'upgrade_failed' &&
      bad.json?.outcome === 'rolled_back' &&
      bad.json?.rolledBack === true &&
      bad.json?.reason === 'exited' &&
      bad.json?.oldPid === pid4 &&
      Number.isInteger(bad.json?.newPid) &&
      bad.json.newPid !== pid4,
    {
      exitCode: bad.exitCode,
      code: bad.json?.code,
      outcome: bad.json?.outcome,
      rolledBack: bad.json?.rolledBack,
      reason: bad.json?.reason,
    },
  );
  const pid5 = bad.json.newPid;
  scenario.trackedPids.add(pid5);
  await scenario.waitExit(pid4);
  const healthAfterRollback = await scenario.waitRunning(pid5);
  await settleStartup(scenario, healthAfterRollback);
  checks.check(
    'rollback restores old build and running service',
    healthAfterRollback.buildId === `desktop@${v2}` &&
      healthAfterRollback.runtimeBuildKey === manifest2.buildKey &&
      healthAfterRollback.pid === pid5,
    {
      buildId: healthAfterRollback.buildId,
      buildKey: healthAfterRollback.runtimeBuildKey,
      pid: healthAfterRollback.pid,
    },
  );
  checks.check(
    'rollback restores links and keeps old build',
    pathLinkTarget(scenario.home, 'runtime/current') === k2DirName &&
      pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey &&
      existsSync(path.join(scenario.home, 'runtime', k1DirName, '.hermit-runtime.json')) &&
      existsSync(path.join(scenario.home, 'runtime', k2DirName, '.hermit-runtime.json')),
    { current: pathLinkTarget(scenario.home, 'runtime/current') },
  );
  const statusAfterRollback = await scenario.status();
  checks.check(
    'status after rollback shows old build and no pending',
    statusAfterRollback.exitCode === 0 &&
      statusAfterRollback.json?.buildKey === manifest2.buildKey &&
      statusAfterRollback.json?.pid === pid5 &&
      statusAfterRollback.json?.pending === null,
    { buildKey: statusAfterRollback.json?.buildKey, pending: statusAfterRollback.json?.pending },
  );
  const stateAfterRollback = readJson(path.join(scenario.home, 'runtime', 'upgrade.json'));
  checks.check(
    'upgrade.json active restored and pending cleared',
    stateAfterRollback.active?.buildKey === manifest2.buildKey &&
      stateAfterRollback.active?.runtimeDir === `runtime/${k2DirName}` &&
      stateAfterRollback.pending === null,
  );
  const wrapperAfterRollback = scenario.runWrapper(wrapper, ['status', '--json']);
  checks.check(
    'wrapper works after rollback',
    wrapperAfterRollback.exitCode === 0 && wrapperAfterRollback.json?.buildKey === manifest2.buildKey,
  );

  // Usage (64) and unsupported stubs (65) exit codes.
  const usageBad = scenario.runWrapper(wrapper, ['status', '--unknown-flag']);
  checks.check('usage error exits 64', usageBad.exitCode === 64 && usageBad.stderr.includes('未知参数'), {
    exitCode: usageBad.exitCode,
  });
  // Service management uses an isolated fake launchctl and launch-agents
  // directory so the acceptance run never touches the real launchd domain.
  const fakeServiceBin = path.join(scenario.dir, 'fake-service-bin');
  const fakeLaunchctlState = path.join(scenario.dir, 'fake-launchctl.state');
  writeFakeLaunchctl(fakeServiceBin, fakeLaunchctlState);
  const isolatedLaunchAgents = path.join(scenario.dir, 'isolated-launch-agents');
  const serviceEnv = {
    ...scenario.env,
    PATH: `${fakeServiceBin}${path.delimiter}${scenario.env.PATH ?? ''}`,
    HERMIT_SERVICE_LAUNCH_AGENTS_DIR: isolatedLaunchAgents,
    FAKE_LAUNCHCTL_STATE: fakeLaunchctlState,
  };
  const expectedServiceLabel = `dev.hermitai.server.${createHash('sha256')
    .update(path.resolve(scenario.home))
    .digest('hex')
    .slice(0, 8)}`;
  const serviceStatusBefore = scenario.runWrapper(wrapper, ['service', 'status', '--json'], {
    env: serviceEnv,
  });
  checks.check(
    'service status before install is not_installed with stable fields',
    serviceStatusBefore.exitCode === 0 &&
      serviceStatusBefore.json?.ok === true &&
      serviceStatusBefore.json?.state === 'not_installed' &&
      serviceStatusBefore.json?.kind === 'launchd' &&
      serviceStatusBefore.json?.label === expectedServiceLabel &&
      serviceStatusBefore.json?.managedRunning === false &&
      serviceStatusBefore.json?.lastResult === null,
    { status: serviceStatusBefore.json },
  );
  const serviceInstall = scenario.runWrapper(wrapper, ['service', 'install', '--json'], {
    env: serviceEnv,
  });
  const servicePlist = path.join(isolatedLaunchAgents, `${expectedServiceLabel}.plist`);
  const servicePlistText = existsSync(servicePlist) ? readFileSync(servicePlist, 'utf8') : '';
  checks.check(
    'service install writes isolated launch agent and defers handover for running server',
    serviceInstall.exitCode === 0 &&
      serviceInstall.json?.ok === true &&
      serviceInstall.json?.action === 'install' &&
      serviceInstall.json?.state === 'installed_enabled' &&
      serviceInstall.json?.kind === 'launchd' &&
      serviceInstall.json?.label === expectedServiceLabel &&
      serviceInstall.json?.serverRunning === true &&
      serviceInstall.json?.changed === true &&
      serviceInstall.json?.handoverDeferred === true &&
      serviceInstall.json?.managedRunning === false &&
      serviceInstall.json?.lastResult === '0',
    { result: serviceInstall.json, exitCode: serviceInstall.exitCode },
  );
  checks.check(
    'isolated launch agent plist is atomic 0600 with stable paths and no token',
    existsSync(servicePlist) &&
      fileMode(servicePlist) === 0o600 &&
      servicePlistText.includes('HERMIT_SERVICE_MANAGED') &&
      servicePlistText.includes(path.join(scenario.home, 'runtime', 'current', 'server', 'src', 'index.ts')) &&
      servicePlistText.includes(path.join(scenario.home, 'runtime', 'node', 'current', 'bin', 'node')) &&
      servicePlistText.includes(path.join(scenario.home, 'logs')) &&
      /<key>HERMIT_SERVICE_MANAGED<\/key>\s*<string>1<\/string>/.test(servicePlistText) &&
      servicePlistText.includes('<key>KeepAlive</key>') &&
      servicePlistText.includes('<false/>') &&
      servicePlistText.includes('<key>ThrottleInterval</key>') &&
      servicePlistText.includes('<integer>10</integer>') &&
      servicePlistText.includes('<key>RunAtLoad</key>') &&
      servicePlistText.includes('<true/>') &&
      scenario.token &&
      !servicePlistText.includes(scenario.token) &&
      !servicePlistText.includes(path.join(scenario.home, 'token')),
    { mode: fileMode(servicePlist), label: expectedServiceLabel },
  );
  const serviceStatusAfterInstall = scenario.runWrapper(wrapper, ['service', 'status', '--json'], {
    env: serviceEnv,
  });
  checks.check(
    'service status reports installed_enabled and deferred handover while server runs',
    serviceStatusAfterInstall.exitCode === 0 &&
      serviceStatusAfterInstall.json?.ok === true &&
      serviceStatusAfterInstall.json?.state === 'installed_enabled' &&
      serviceStatusAfterInstall.json?.managedRunning === false &&
      serviceStatusAfterInstall.json?.serverRunning === true &&
      serviceStatusAfterInstall.json?.serviceManaged === false &&
      serviceStatusAfterInstall.json?.handoverDeferred === true &&
      serviceStatusAfterInstall.json?.label === expectedServiceLabel,
    { status: serviceStatusAfterInstall.json },
  );
  const serviceLogs = await scenario.desktopEvents();
  const serviceLogEvents = serviceLogs.filter((event) => String(event.msg ?? '').startsWith('service_'));
  checks.check(
    'service install logs handover_deferred and installed without home or token',
    serviceLogEvents.some(
      (event) => event.msg === 'service_handover_deferred' && event.data?.reason === 'server_running',
    ) &&
      serviceLogEvents.some((event) => event.msg === 'service_installed' && event.data?.handover === 'deferred') &&
      serviceLogEvents.every((event) => {
        const serialized = JSON.stringify(event.data ?? {});
        return (
          !serialized.includes(scenario.home) &&
          !serialized.includes(scenario.dir) &&
          (!scenario.token || !serialized.includes(scenario.token))
        );
      }),
    { events: serviceLogEvents.map((event) => event.msg) },
  );
  const serviceUninstall = scenario.runWrapper(wrapper, ['service', 'uninstall', '--json'], {
    env: serviceEnv,
  });
  checks.check(
    'service uninstall removes only the isolated unit and leaves detached server running',
    serviceUninstall.exitCode === 0 &&
      serviceUninstall.json?.ok === true &&
      serviceUninstall.json?.action === 'uninstall' &&
      serviceUninstall.json?.state === 'not_installed' &&
      serviceUninstall.json?.kind === 'launchd' &&
      serviceUninstall.json?.label === expectedServiceLabel &&
      serviceUninstall.json?.changed === true &&
      serviceUninstall.json?.managedRunning === false &&
      serviceUninstall.json?.serviceStopped === false &&
      serviceUninstall.json?.detachedServerRunning === true &&
      !existsSync(servicePlist) &&
      isAlive(pid5),
    { result: serviceUninstall.json, plistExists: existsSync(servicePlist) },
  );
  const serviceStatusAfterUninstall = scenario.runWrapper(wrapper, ['service', 'status', '--json'], {
    env: serviceEnv,
  });
  checks.check(
    'service status after uninstall is not_installed',
    serviceStatusAfterUninstall.exitCode === 0 &&
      serviceStatusAfterUninstall.json?.state === 'not_installed' &&
      serviceStatusAfterUninstall.json?.managedRunning === false &&
      serviceStatusAfterUninstall.json?.serverRunning === true &&
      serviceStatusAfterUninstall.json?.handoverDeferred === false,
    { status: serviceStatusAfterUninstall.json },
  );
  const cleanupDryRun = scenario.runWrapper(wrapper, ['cleanup', '--dry-run', '--json']);
  checks.check(
    'cleanup --dry-run succeeds and plans no deletion of the active/grace-protected runtime',
    cleanupDryRun.exitCode === 0 &&
      cleanupDryRun.json?.ok === true &&
      cleanupDryRun.json?.dryRun === true &&
      cleanupDryRun.json?.counts?.removedBuilds === 0 &&
      Array.isArray(cleanupDryRun.json?.plan?.builds) &&
      cleanupDryRun.json.plan.builds.length === 0,
    { exitCode: cleanupDryRun.exitCode, plan: cleanupDryRun.json?.plan },
  );
  checks.check(
    'cleanup dry-run and isolated service checks left active runtime unchanged',
    readJson(path.join(scenario.home, 'runtime', 'upgrade.json')).active?.buildKey === manifest2.buildKey,
  );

  const events = await scenario.desktopEvents();
  checks.check(
    'upgrade log events recorded',
    events.some(
      (event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'skipped' && event.data?.reason === 'busy',
    ) &&
      events.some((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'upgraded') &&
      events.some((event) => event.msg === 'cli_upgrade' && event.data?.reason === 'downgrade_required') &&
      events.some(
        (event) =>
          event.msg === 'cli_upgrade' && event.data?.outcome === 'rolled_back' && event.data?.reason === 'exited',
      ) &&
      events.some(
        (event) => event.msg === 'server_upgrade_started' && event.data?.targetBuildKey === manifest2.buildKey,
      ) &&
      events.some(
        (event) => event.msg === 'server_upgrade_completed' && event.data?.targetBuildKey === manifest2.buildKey,
      ) &&
      events.some(
        (event) => event.msg === 'server_upgrade_rolled_back' && event.data?.targetBuildKey === manifestBad.buildKey,
      ),
    { cliUpgradeEventCount: events.filter((event) => event.msg === 'cli_upgrade').length },
  );
  await scenario.snapshotLogs(evidenceDir, 'scenario4-logs');

  const stopFinal = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check('final stop exit 0', stopFinal.exitCode === 0 && stopFinal.json?.stopped === true);
  await scenario.waitExit(pid5);

  // Exit code 2: rollback unavailable (old layout incomplete) in a fresh home.
  const home2 = path.join(scenario.dir, '数据 目录', 'home2 回滚不可用');
  const archiveRoot2 = path.join(scenario.dir, '归档 目录', 'K1 二次');
  cloneDir(template, archiveRoot2);
  const env2 = cleanEnv({
    HERMIT_DESKTOP_HOME: home2,
    HERMIT_DESKTOP_PORT: String(scenario.port),
    CLAUDE_CONFIG_DIR: path.join(scenario.dir, 'claude2 配置'),
    CODEX_HOME: path.join(scenario.dir, 'codex2 配置'),
  });
  mkdirSync(home2, { recursive: true });
  mkdirSync(env2.CLAUDE_CONFIG_DIR, { recursive: true });
  mkdirSync(env2.CODEX_HOME, { recursive: true });
  prewarmRuntimeCache({ home: home2 }, template, templateManifest);
  const args2 = ['--home', home2, '--port', String(scenario.port)];
  const install2 = invokeWrapper(
    wrapperPathFor(archiveRoot2, scenario.platform),
    [...args2, 'install', archiveRoot2, '--json'],
    {
      cwd: scenario.dir,
      env: env2,
    },
  );
  checks.check('second home install exit 0', install2.status === 0 && parseJson(install2.stdout)?.ok === true);
  const wrapper2 = installedWrapperPath(home2, scenario.platform);
  const start2 = invokeWrapper(wrapper2, [...args2, 'start', '--json'], { cwd: scenario.dir, env: env2 });
  const startJson2 = parseJson(start2.stdout);
  checks.check('second home start exit 0', start2.status === 0 && startJson2?.ok === true);
  const pidA = startJson2.pid;
  scenario.trackedPids.add(pidA);
  await waitFor(
    async () => {
      if (!isAlive(pidA)) return false;
      const tokenFile = path.join(home2, 'token');
      if (!existsSync(tokenFile)) return false;
      const t = readFileSync(tokenFile, 'utf8').trim();
      scenario.secrets.push(t);
      try {
        const response = await fetch(`http://127.0.0.1:${scenario.port}/api/health`, {
          headers: { Authorization: `Bearer ${t}` },
          signal: AbortSignal.timeout(3000),
        });
        return response.status === 200;
      } catch {
        return false;
      }
    },
    30_000,
    'second home server health',
  );
  const oldMarker = path.join(home2, 'runtime', k1DirName, 'web', 'dist', 'index.html');
  rmSync(oldMarker);
  checks.check('old layout made incomplete for rollback-unavailable case', !existsSync(oldMarker));
  const rollbackUnavailable = invokeWrapper(wrapper2, [...args2, 'upgrade', kbadRoot, '--json'], {
    cwd: scenario.dir,
    env: env2,
    timeout: 120_000,
  });
  const rollbackUnavailableJson = parseJson(rollbackUnavailable.stdout);
  checks.check(
    'rollback-unavailable upgrade exits 2 with manual code',
    rollbackUnavailable.status === 2 &&
      rollbackUnavailableJson?.ok === false &&
      rollbackUnavailableJson?.code === 'upgrade_rollback_failed' &&
      rollbackUnavailableJson?.outcome === 'rollback_failed' &&
      rollbackUnavailableJson?.reason === 'rollback_unavailable',
    {
      exitCode: rollbackUnavailable.status,
      code: rollbackUnavailableJson?.code,
      outcome: rollbackUnavailableJson?.outcome,
      reason: rollbackUnavailableJson?.reason,
    },
  );
  if (isAlive(pidA)) {
    try {
      process.kill(pidA, 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const desktopRaw2 = await (async () => {
    const file = path.join(home2, 'logs', 'desktop.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  })();
  const events2 = desktopRaw2
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  checks.check(
    'exit-2 path logs cli_upgrade rollback_failed',
    events2.some((event) => event.msg === 'cli_upgrade' && event.data?.outcome === 'rollback_failed'),
  );

  return {
    checks: checks.checks,
    archives: {
      k1: { version: templateManifest.version, buildKey: templateManifest.buildKey, sha256SumsVerified: true },
      k2: {
        version: v2,
        buildKey: manifest2.buildKey,
        adHocTampered: ['VERSION', '.hermit-stage.json(version,buildKey,builtAt)'],
      },
      kbad: {
        version: vbad,
        buildKey: manifestBad.buildKey,
        adHocTampered: [
          'VERSION',
          '.hermit-stage.json(version,buildKey,builtAt)',
          'server/src/index.ts(process.exit(1))',
        ],
      },
    },
    busy: {
      refused: scenario.record(busyRefused),
      idleSkipped: scenario.record(idleSkipped),
      statusAfterBusyRefusal: scenario.record(statusAfterBusyRefusal),
      statusAfterIdleSkip: scenario.record(statusAfterIdleSkip),
    },
    upgradeIdle: scenario.record(upgrade2),
    linksAfterUpgrade: {
      current: pathLinkTarget(scenario.home, 'runtime/current'),
      nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
      oldBuildRetained: true,
    },
    wrapperAfterUpgrade: scenario.record(wrapperStatus2),
    downgrade: {
      refused: scenario.record(downgradeRefused),
      confirmRequired: scenario.record(downgradeConfirm),
      explicit: scenario.record(downgrade),
      wrapperAfterDowngrade: scenario.record(wrapperAfterDowngrade),
    },
    upgradeAgain: scenario.record(upgradeAgain),
    badPackage: scenario.record(bad),
    healthAfterRollback: sanitizeValue(healthAfterRollback, scenario.secrets, scenario.replacements),
    statusAfterRollback: scenario.record(statusAfterRollback),
    wrapperAfterRollback: scenario.record(wrapperAfterRollback),
    exitCodes: {
      success: 0,
      busyOrRefused: 1,
      rollbackUnavailable: rollbackUnavailable.status,
      usage: usageBad.exitCode,
      cleanupDryRun: cleanupDryRun.exitCode,
    },
    usage: scenario.record(usageBad),
    service: {
      label: expectedServiceLabel,
      plistMode: fileMode(servicePlist),
      statusBefore: scenario.record(serviceStatusBefore),
      install: scenario.record(serviceInstall),
      statusAfterInstall: scenario.record(serviceStatusAfterInstall),
      uninstall: scenario.record(serviceUninstall),
      statusAfterUninstall: scenario.record(serviceStatusAfterUninstall),
      logEvents: serviceLogEvents.map((event) => event.msg),
      isolatedManager: 'fake launchctl + HERMIT_SERVICE_LAUNCH_AGENTS_DIR; real launchd untouched',
    },
    cleanupDryRun: scenario.record(cleanupDryRun),
    finalStop: scenario.record(stopFinal),
    rollbackUnavailable: {
      exitCode: rollbackUnavailable.status,
      json: sanitizeValue(rollbackUnavailableJson, scenario.secrets, scenario.replacements),
    },
    adHocWarning:
      'K2/Kbad 为基于真实归档的 ad-hoc 副本，仅篡改 VERSION 与 .hermit-stage.json 的 version/buildKey/builtAt（坏包另改 server/src/index.ts），F4a 角色归档同步更新 .hermit-release.json 的对应字段，并同步重算 SHA256SUMS；两者通过安装完整性校验，Kbad 仍因启动失败触发回滚。',
  };
}

const GC_DAY_MS = 24 * 60 * 60 * 1000;

function writeSyntheticDeps(scenario, key, date) {
  const dir = path.join(scenario.home, 'runtime', 'deps', key);
  mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'export const dep = 1;\n');
  writeFileSync(path.join(dir, '.hermit-deps.json'), `${JSON.stringify({ format: 1, depsKey: key })}\n`);
  const stamp = date ?? new Date(Date.now() - 30 * GC_DAY_MS);
  for (const file of [
    path.join(dir, '.hermit-deps.json'),
    path.join(dir, 'node_modules'),
    path.join(dir, 'node_modules', 'dep'),
    dir,
  ]) {
    utimesSync(file, stamp, stamp);
  }
  return dir;
}

function writeSyntheticNode(scenario, nodeVersion, date) {
  const key = `node-${nodeVersion}-${scenario.platform}-${scenario.arch}`;
  const dir = path.join(scenario.home, 'runtime', 'node', key);
  const binary = scenario.platform === 'win32' ? 'node.exe' : path.join('bin', 'node');
  mkdirSync(path.dirname(path.join(dir, binary)), { recursive: true });
  writeFileSync(path.join(dir, binary), '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  writeFileSync(path.join(dir, 'LICENSE'), 'license fixture\n');
  const marker = path.join(dir, '.hermit-node.json');
  writeFileSync(
    marker,
    `${JSON.stringify({ format: 1, nodeKey: key, nodeVersion, platform: scenario.platform, arch: scenario.arch })}\n`,
  );
  const stamp = date ?? new Date(Date.now() - 30 * GC_DAY_MS);
  utimesSync(marker, stamp, stamp);
  utimesSync(dir, stamp, stamp);
  return { key, dir };
}

function writeSyntheticBuild(scenario, options) {
  const { buildId, buildKey, depsKey, nodeKey, nodeVersion, date, markerOverrides } = options;
  const safeBuildId = buildId.replace(/[^A-Za-z0-9._@-]+/g, '_');
  const name = `${safeBuildId}-${scenario.platform}-${scenario.arch}-${buildKey}`;
  const dir = path.join(scenario.home, 'runtime', name);
  mkdirSync(path.join(dir, 'server', 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'server', 'src', 'index.ts'), 'console.log("fixture");\n');
  writeFileSync(path.join(dir, 'web', 'dist', 'index.html'), '<!doctype html><title>fixture</title>');
  symlinkSync(path.join('..', '..', 'deps', depsKey, 'node_modules'), path.join(dir, 'server', 'node_modules'), 'dir');
  const marker = path.join(dir, '.hermit-runtime.json');
  writeFileSync(
    marker,
    `${JSON.stringify({
      format: 1,
      buildKey,
      depsKey,
      buildId,
      platform: scenario.platform,
      arch: scenario.arch,
      builtAt: '2026-12-01T00:00:00.000Z',
      launcher: 'node',
      nodeKey,
      nodeVersion,
      ...(markerOverrides ?? {}),
    })}\n`,
  );
  const stamp = date ?? new Date(Date.now() - 30 * GC_DAY_MS);
  utimesSync(marker, stamp, stamp);
  utimesSync(dir, stamp, stamp);
  return { name, dir, marker };
}

function writeUpgradeStateForGc(scenario, state) {
  const file = path.join(scenario.home, 'runtime', 'upgrade.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

function descriptorForGcBuild(buildId, buildKey, depsKey, runtimeDirName, scenario) {
  return {
    buildKey,
    depsKey,
    buildId,
    appVersion: buildId.replace(/^desktop@/, ''),
    builtAt: null,
    platform: scenario.platform,
    arch: scenario.arch,
    runtimeDir: `runtime/${runtimeDirName}`,
  };
}

function snapshotRuntimeShallow(home) {
  const runtimeRoot = path.join(home, 'runtime');
  const result = {};
  const list = (relative) => {
    const dir = relative ? path.join(runtimeRoot, relative) : runtimeRoot;
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .sort()
      .map((name) => {
        const rel = relative ? `${relative}/${name}` : name;
        const full = path.join(dir, name);
        let stats;
        try {
          stats = lstatSync(full);
        } catch {
          return { rel };
        }
        return {
          rel,
          kind: stats.isSymbolicLink() ? 'link' : stats.isDirectory() ? 'dir' : 'file',
          mtimeMs: Math.round(stats.mtimeMs),
          size: stats.isFile() ? stats.size : undefined,
        };
      });
  };
  result.root = list('');
  result.locks = list('.locks');
  for (const entry of result.root) {
    if (entry.rel === 'node' || entry.rel === 'deps') {
      result[entry.rel] = list(entry.rel).map((child) => ({
        ...child,
        mtimeMs: existsSync(path.join(runtimeRoot, child.rel))
          ? Math.round(lstatSync(path.join(runtimeRoot, child.rel)).mtimeMs)
          : null,
      }));
    } else if (entry.kind === 'dir') {
      const marker = path.join(runtimeRoot, entry.rel, '.hermit-runtime.json');
      result[entry.rel] = existsSync(marker) ? Math.round(lstatSync(marker).mtimeMs) : null;
    }
  }
  return result;
}

async function scenario5({ scenario, template, templateManifest, checks, evidenceDir }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const archiveRoot = cloneTemplate(template, scenario, 'S5 真实');
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  checks.check('scenario5 install exit 0', install.exitCode === 0 && install.json?.ok === true);
  const wrapper = scenario.installWrapper;
  const start = scenario.runWrapper(wrapper, ['start', '--json'], { cwd: scenario.dir });
  checks.check('scenario5 start exit 0', start.exitCode === 0 && start.json?.ok === true);
  const serverPid = start.json.pid;
  scenario.trackedPids.add(serverPid);
  await scenario.waitRunning(serverPid);
  await scenario.readToken();
  const runtimeRoot = path.join(scenario.home, 'runtime');
  const activeName = pathLinkTarget(scenario.home, 'runtime/current');

  // Isolated fake service enabled alongside the running shell server.
  const fakeServiceBin = path.join(scenario.dir, 'fake-service-bin');
  const fakeLaunchctlState = path.join(scenario.dir, 'fake-launchctl.state');
  writeFakeLaunchctl(fakeServiceBin, fakeLaunchctlState);
  const isolatedLaunchAgents = path.join(scenario.dir, 'isolated-launch-agents');
  const serviceEnv = {
    ...scenario.env,
    PATH: `${fakeServiceBin}${path.delimiter}${scenario.env.PATH ?? ''}`,
    HERMIT_SERVICE_LAUNCH_AGENTS_DIR: isolatedLaunchAgents,
    FAKE_LAUNCHCTL_STATE: fakeLaunchctlState,
  };
  const expectedServiceLabel = `dev.hermitai.server.${createHash('sha256')
    .update(path.resolve(scenario.home))
    .digest('hex')
    .slice(0, 8)}`;
  const serviceInstall = scenario.runWrapper(wrapper, ['service', 'install', '--json'], { env: serviceEnv });
  const servicePlist = path.join(isolatedLaunchAgents, `${expectedServiceLabel}.plist`);
  checks.check(
    'scenario5 service install succeeds with isolated fake launchctl',
    serviceInstall.exitCode === 0 &&
      serviceInstall.json?.state === 'installed_enabled' &&
      serviceInstall.json?.handoverDeferred === true &&
      existsSync(servicePlist),
    { exitCode: serviceInstall.exitCode, state: serviceInstall.json?.state },
  );

  const oldDate = new Date(Date.now() - 30 * GC_DAY_MS);
  const recentDate = new Date(Date.now() - 60_000);
  const templateNodeKey = templateManifest.nodeKey;
  const templateNodeVersion = templateManifest.nodeVersion;
  const sharedDeps = 'depsShared01';
  const garbageDeps = 'depsGarbage1';
  const orphanGarbageDeps = 'depsGarbage2';
  const orphanDeps = 'depsOrphan01';
  writeSyntheticDeps(scenario, sharedDeps, oldDate);
  writeSyntheticDeps(scenario, garbageDeps, oldDate);
  writeSyntheticDeps(scenario, orphanGarbageDeps, oldDate);
  writeSyntheticDeps(scenario, orphanDeps, oldDate);
  const graceNode = writeSyntheticNode(scenario, '21.0.0', oldDate);
  const processNode = writeSyntheticNode(scenario, '23.0.0', oldDate);
  const busyNode = writeSyntheticNode(scenario, '22.0.0', oldDate);
  const garbageNode = writeSyntheticNode(scenario, '19.0.0', oldDate);
  const orphanNode = writeSyntheticNode(scenario, '20.0.0', oldDate);

  const pausedBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.1',
    buildKey: 'pendingx01',
    depsKey: sharedDeps,
    nodeKey: templateNodeKey,
    nodeVersion: templateNodeVersion,
    date: oldDate,
  });
  const fallbackBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.0',
    buildKey: 'fallbackx1',
    depsKey: sharedDeps,
    nodeKey: templateNodeKey,
    nodeVersion: templateNodeVersion,
    date: oldDate,
  });
  const backoffBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.2',
    buildKey: 'backoffx1',
    depsKey: sharedDeps,
    nodeKey: templateNodeKey,
    nodeVersion: templateNodeVersion,
    date: oldDate,
  });
  const graceBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.3',
    buildKey: 'gracex001',
    depsKey: sharedDeps,
    nodeKey: graceNode.key,
    nodeVersion: '21.0.0',
    date: recentDate,
  });
  const copyBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.4',
    buildKey: 'copyx001',
    depsKey: sharedDeps,
    nodeKey: templateNodeKey,
    nodeVersion: templateNodeVersion,
    date: oldDate,
  });
  const processBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.5',
    buildKey: 'procx001',
    depsKey: sharedDeps,
    nodeKey: processNode.key,
    nodeVersion: '23.0.0',
    date: oldDate,
  });
  const busyBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.6',
    buildKey: 'busyx001',
    depsKey: garbageDeps,
    nodeKey: busyNode.key,
    nodeVersion: '22.0.0',
    date: oldDate,
  });
  const garbageBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@9.0.7',
    buildKey: 'garbx001',
    depsKey: orphanGarbageDeps,
    nodeKey: garbageNode.key,
    nodeVersion: '19.0.0',
    date: oldDate,
  });

  const copyLock = path.join(runtimeRoot, '.locks', `build-${copyBuild.name}.lock`);
  mkdirSync(path.dirname(copyLock), { recursive: true });
  writeFileSync(
    copyLock,
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'copy-live' })}\n`,
    { mode: 0o600 },
  );
  const liveLock = path.join(runtimeRoot, '.locks', 'live-other.lock');
  writeFileSync(
    liveLock,
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'live' })}\n`,
    { mode: 0o600 },
  );
  const staleLock = path.join(runtimeRoot, '.locks', 'stale-dead.lock');
  writeFileSync(
    staleLock,
    `${JSON.stringify({ pid: 2147483001, startedAt: oldDate.toISOString(), nonce: 'dead' })}\n`,
    { mode: 0o600 },
  );
  utimesSync(staleLock, oldDate, oldDate);
  utimesSync(liveLock, oldDate, oldDate);
  utimesSync(copyLock, oldDate, oldDate);

  const oldTmp = path.join(runtimeRoot, `.tmp-${garbageBuild.name}-2147483002-aaa-bbb`);
  const recentTmp = path.join(runtimeRoot, `.tmp-${garbageBuild.name}-${process.pid}-ccc-ddd`);
  const activePidTmp = path.join(runtimeRoot, `.tmp-${pausedBuild.name}-${process.pid}-eee-fff`);
  for (const dir of [oldTmp, recentTmp, activePidTmp]) mkdirSync(dir, { recursive: true });
  utimesSync(oldTmp, oldDate, oldDate);
  utimesSync(recentTmp, recentDate, recentDate);
  utimesSync(activePidTmp, oldDate, oldDate);

  const busyLockedDir = path.join(busyBuild.dir, 'busy');
  mkdirSync(busyLockedDir, { recursive: true });
  writeFileSync(path.join(busyLockedDir, 'child.txt'), 'x');
  utimesSync(busyBuild.dir, oldDate, oldDate);

  const refChild = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', path.join(processBuild.dir, 'server', 'src', 'index.ts')],
    { stdio: 'ignore' },
  );
  scenario.trackedPids.add(refChild.pid);
  const nodeRefChild = spawn(path.join(processNode.dir, 'bin', 'node'), [], {
    stdio: 'ignore',
  });
  scenario.trackedPids.add(nodeRefChild.pid);
  await sleep(250);

  const activeDescriptor = {
    ...descriptorForGcBuild(
      `desktop@${templateManifest.version}`,
      templateManifest.buildKey,
      templateManifest.depsKey,
      activeName,
      scenario,
    ),
    observedAt: new Date().toISOString(),
    pid: serverPid,
  };
  const fallbackDescriptor = descriptorForGcBuild(
    'desktop@9.0.0',
    'fallbackx1',
    sharedDeps,
    fallbackBuild.name,
    scenario,
  );
  const pendingBase = {
    attempts: 1,
    nextEligibleAt: null,
    registeredAt: new Date().toISOString(),
    registeredBy: { appVersion: '9.0.2', pid: process.pid },
    notified: true,
    fallback: fallbackDescriptor,
  };
  const backoffState = {
    version: 1,
    active: activeDescriptor,
    pending: {
      ...pendingBase,
      target: descriptorForGcBuild('desktop@9.0.2', 'backoffx1', sharedDeps, backoffBuild.name, scenario),
      status: 'backoff',
    },
  };
  const pausedState = {
    version: 1,
    active: activeDescriptor,
    pending: {
      ...pendingBase,
      target: descriptorForGcBuild('desktop@9.0.1', 'pendingx01', sharedDeps, pausedBuild.name, scenario),
      status: 'paused',
    },
  };
  const gcEnv = { ...scenario.env, HERMIT_RUNTIME_GC_GRACE_MS: String(GC_DAY_MS) };

  writeUpgradeStateForGc(scenario, backoffState);
  const backoffDry = scenario.runWrapper(wrapper, ['cleanup', '--dry-run', '--json'], { env: gcEnv });
  const backoffEntry = (backoffDry.json?.entries ?? []).find((entry) => entry.name === backoffBuild.name);
  const backoffNode = (backoffDry.json?.entries ?? []).find((entry) => entry.name === `node/${processNode.key}`);
  checks.check(
    'backoff pending target is protected in dry-run and disk is unchanged',
    backoffDry.exitCode === 0 &&
      backoffDry.json?.ok === true &&
      backoffDry.json?.dryRun === true &&
      backoffEntry?.action === 'protected' &&
      backoffEntry?.reasons.includes('upgrade_pending_backoff') &&
      backoffNode?.action === 'protected' &&
      backoffNode?.reasons.includes('process_reference') &&
      existsSync(backoffBuild.dir),
    { entry: backoffEntry, node: backoffNode },
  );

  writeUpgradeStateForGc(scenario, pausedState);
  const beforeDry = snapshotRuntimeShallow(scenario.home);
  const dry = scenario.runWrapper(wrapper, ['cleanup', '--dry-run', '--json'], { env: gcEnv });
  const afterDry = snapshotRuntimeShallow(scenario.home);
  const dryEntries = dry.json?.entries ?? [];
  const entryByName = (name) => dryEntries.find((entry) => entry.name === name);
  checks.check(
    'dry-run lists protected/planned entries with reasons and does not modify the runtime tree',
    dry.exitCode === 0 &&
      dry.json?.ok === true &&
      dry.json?.dryRun === true &&
      dry.json?.plan?.builds?.includes(garbageBuild.name) &&
      dry.json?.plan?.builds?.includes(backoffBuild.name) &&
      entryByName(pausedBuild.name)?.action === 'protected' &&
      entryByName(pausedBuild.name)?.reasons.includes('upgrade_pending_paused') &&
      entryByName(fallbackBuild.name)?.reasons.includes('upgrade_fallback') &&
      entryByName(activeName)?.reasons.includes('upgrade_active') &&
      entryByName(activeName)?.reasons.includes('current_link') &&
      entryByName(activeName)?.reasons.includes('process_reference') &&
      entryByName(graceBuild.name)?.reasons.includes('grace') &&
      entryByName(copyBuild.name)?.reasons.includes('copy_in_progress') &&
      entryByName(processBuild.name)?.reasons.includes('process_reference') &&
      entryByName(`node/${templateNodeKey}`)?.reasons.includes('node_current_link') &&
      JSON.stringify(beforeDry) === JSON.stringify(afterDry) &&
      !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')) &&
      !existsSync(path.join(runtimeRoot, '.locks', 'ops.lock')),
    { dryExit: dry.exitCode, messages: dry.stderr.slice(-300) },
  );
  const dryGcEvents = (await scenario.desktopEvents()).filter((event) =>
    String(event.msg ?? '').startsWith('runtime_gc_'),
  );
  checks.check('dry-run writes no runtime_gc log events', dryGcEvents.length === 0, { count: dryGcEvents.length });

  chmodSync(busyLockedDir, 0o555);
  let real;
  try {
    real = scenario.runWrapper(wrapper, ['cleanup', '--json'], { env: gcEnv });
  } finally {
    chmodSync(busyLockedDir, 0o755);
  }
  const realJson = real.json;
  const entriesAfter = realJson?.entries ?? [];
  const afterByName = (name) => entriesAfter.find((entry) => entry.name === name);
  checks.check(
    'real cleanup exits 0 with deferred warning and removes only unreferenced expired entries',
    real.exitCode === 0 &&
      realJson?.ok === true &&
      realJson?.dryRun === false &&
      realJson?.counts?.removedBuilds === 2 &&
      realJson?.counts?.deferred >= 1 &&
      real.stderr.includes('警告') &&
      !existsSync(garbageBuild.dir) &&
      !existsSync(backoffBuild.dir) &&
      !existsSync(path.join(runtimeRoot, 'deps', orphanGarbageDeps)) &&
      !existsSync(path.join(runtimeRoot, 'deps', orphanDeps)) &&
      !existsSync(garbageNode.dir) &&
      !existsSync(orphanNode.dir) &&
      !existsSync(oldTmp) &&
      !existsSync(staleLock) &&
      existsSync(recentTmp) &&
      existsSync(activePidTmp) &&
      existsSync(liveLock),
    {
      exitCode: real.exitCode,
      counts: realJson?.counts,
      removed: realJson?.removed,
      busyEntry: afterByName(busyBuild.name),
      busyExists: existsSync(busyBuild.dir),
      stderrTail: real.stderr.slice(-500),
    },
  );
  checks.check(
    'protected builds and service current layout/node/deps stay intact, shared deps retain references',
    existsSync(path.join(runtimeRoot, activeName)) &&
      existsSync(pausedBuild.dir) &&
      existsSync(fallbackBuild.dir) &&
      existsSync(graceBuild.dir) &&
      existsSync(copyBuild.dir) &&
      existsSync(processBuild.dir) &&
      existsSync(busyBuild.dir) &&
      afterByName(pausedBuild.name)?.action === 'protected' &&
      afterByName(copyBuild.name)?.reasons.includes('copy_in_progress') &&
      afterByName(processBuild.name)?.reasons.includes('process_reference') &&
      afterByName(busyBuild.name)?.action === 'deferred' &&
      afterByName(busyBuild.name)?.reasons.includes('busy') &&
      existsSync(path.join(runtimeRoot, 'deps', templateManifest.depsKey)) &&
      existsSync(path.join(runtimeRoot, 'deps', sharedDeps)) &&
      existsSync(path.join(runtimeRoot, 'deps', garbageDeps)) &&
      existsSync(path.join(runtimeRoot, 'node', templateNodeKey)) &&
      existsSync(graceNode.dir) &&
      existsSync(processNode.dir) &&
      existsSync(busyNode.dir) &&
      afterByName(graceBuild.name)?.reasons.includes('grace'),
    {
      paused: afterByName(pausedBuild.name),
      busy: afterByName(busyBuild.name),
      grace: afterByName(graceBuild.name),
    },
  );
  const serviceStillKeepsCurrent = scenario.runWrapper(wrapper, ['service', 'status', '--json'], { env: serviceEnv });
  checks.check(
    'service status still reports the enabled service after GC',
    serviceStillKeepsCurrent.exitCode === 0 &&
      serviceStillKeepsCurrent.json?.state === 'installed_enabled' &&
      existsSync(servicePlist),
    { state: serviceStillKeepsCurrent.json?.state },
  );

  const gcEvents = (await scenario.desktopEvents()).filter((event) =>
    String(event.msg ?? '').startsWith('runtime_gc_'),
  );
  checks.check(
    'GC logs started/completed/entry_failed with relative names and no home/token leaks',
    gcEvents.some((event) => event.msg === 'runtime_gc_started') &&
      gcEvents.some((event) => event.msg === 'runtime_gc_completed') &&
      gcEvents.some(
        (event) =>
          event.msg === 'runtime_gc_entry_failed' &&
          event.level === 'warn' &&
          event.data?.kind === 'build' &&
          event.data?.result === 'deferred' &&
          !String(event.data?.name ?? '').startsWith('/'),
      ) &&
      gcEvents.every((event) => {
        const serialized = JSON.stringify(event.data ?? {});
        return (
          !serialized.includes(scenario.home) &&
          !serialized.includes(scenario.dir) &&
          !serialized.includes(scenario.token ?? '\u0000')
        );
      }) &&
      typeof realJson?.decisionMs === 'number' &&
      realJson.decisionMs <= 200,
    {
      messages: gcEvents.map((event) => event.msg),
      decisionMs: realJson?.decisionMs,
      durationMs: realJson?.durationMs,
    },
  );

  // Live gc.lock / ops.lock skip with lock_busy / ops_busy.
  const gcLock = path.join(runtimeRoot, '.locks', 'gc.lock');
  writeFileSync(
    gcLock,
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'live-gc' })}\n`,
    { mode: 0o600 },
  );
  const lockBusy = scenario.runWrapper(wrapper, ['cleanup', '--json'], { env: gcEnv });
  rmSync(gcLock, { force: true });
  checks.check(
    'cleanup exits non-zero with lock_busy while another GC lock is live',
    lockBusy.exitCode === 1 &&
      lockBusy.json?.ok === false &&
      lockBusy.json?.code === 'cleanup_locked' &&
      lockBusy.json?.reason === 'lock_busy',
    { exitCode: lockBusy.exitCode, json: lockBusy.json },
  );
  const opsLock = path.join(runtimeRoot, '.locks', 'ops.lock');
  writeFileSync(
    opsLock,
    `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce: 'live-ops' })}\n`,
    { mode: 0o600 },
  );
  const opsBusy = scenario.runWrapper(wrapper, ['cleanup', '--json'], { env: gcEnv });
  rmSync(opsLock, { force: true });
  checks.check(
    'cleanup exits non-zero with ops_busy while ops lock is live',
    opsBusy.exitCode === 1 &&
      opsBusy.json?.ok === false &&
      opsBusy.json?.code === 'cleanup_locked' &&
      opsBusy.json?.reason === 'ops_busy',
    { exitCode: opsBusy.exitCode, json: opsBusy.json },
  );

  // Snapshot unavailable: shadow ps with a failing stub so host.snapshot() returns null.
  const fakePsBin = path.join(scenario.dir, 'fake-ps-bin');
  mkdirSync(fakePsBin, { recursive: true });
  writeFileSync(path.join(fakePsBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const snapshotUnavailable = scenario.runWrapper(wrapper, ['cleanup', '--json'], {
    env: { ...gcEnv, PATH: `${fakePsBin}${path.delimiter}${gcEnv.PATH ?? ''}` },
  });
  checks.check(
    'cleanup skips with snapshot_unavailable when process snapshot is unavailable',
    snapshotUnavailable.exitCode === 1 &&
      snapshotUnavailable.json?.ok === false &&
      snapshotUnavailable.json?.code === 'cleanup_failed' &&
      snapshotUnavailable.json?.reason === 'snapshot_unavailable',
    { exitCode: snapshotUnavailable.exitCode, json: snapshotUnavailable.json },
  );

  // A stable-link server process is protected through server.json's
  // runtimeBuildKey mapping even after runtime/current already points at B.
  const legacyDeps = 'depsLegacy01';
  writeSyntheticDeps(scenario, legacyDeps, oldDate);
  const legacyNode = writeSyntheticNode(scenario, '18.0.0', oldDate);
  const legacyBuildKey = 'legacyt01';
  const legacyBuild = writeSyntheticBuild(scenario, {
    buildId: 'desktop@8.0.0',
    buildKey: legacyBuildKey,
    depsKey: legacyDeps,
    nodeKey: legacyNode.key,
    nodeVersion: '18.0.0',
    date: oldDate,
  });
  const stableChild = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', path.join(runtimeRoot, 'current', 'server', 'src', 'index.ts')],
    { stdio: 'ignore' },
  );
  scenario.trackedPids.add(stableChild.pid);
  await sleep(250);
  const serverJsonPath = path.join(scenario.home, 'server.json');
  const originalServerJson = readFileSync(serverJsonPath);
  let legacyCleanup;
  try {
    const instance = JSON.parse(originalServerJson.toString('utf8'));
    writeFileSync(
      serverJsonPath,
      `${JSON.stringify({
        ...instance,
        pid: stableChild.pid,
        runtimeBuildKey: legacyBuildKey,
        runtimePlatform: scenario.platform,
        runtimeArch: scenario.arch,
        runtimeLauncher: 'node',
      })}\n`,
      { mode: 0o600 },
    );
    legacyCleanup = scenario.runWrapper(wrapper, ['cleanup', '--json'], { env: gcEnv });
  } finally {
    writeFileSync(serverJsonPath, originalServerJson, { mode: 0o600 });
    stableChild.kill('SIGTERM');
  }
  const legacyEntries = legacyCleanup?.json?.entries ?? [];
  const legacyBuildEntry = legacyEntries.find((entry) => entry.name === legacyBuild.name);
  const legacyDepsEntry = legacyEntries.find((entry) => entry.name === `deps/${legacyDeps}`);
  const legacyNodeEntry = legacyEntries.find((entry) => entry.name === `node/${legacyNode.key}`);
  const legacyDepsProtected =
    (legacyDepsEntry?.action === 'protected' && legacyDepsEntry?.reasons.includes('referenced')) ||
    (legacyDepsEntry?.action === 'skipped' && legacyDepsEntry?.reasons.includes('unverified_present'));
  const legacyNodeProtected =
    (legacyNodeEntry?.action === 'protected' && legacyNodeEntry?.reasons.includes('referenced')) ||
    (legacyNodeEntry?.action === 'skipped' && legacyNodeEntry?.reasons.includes('unverified_present'));
  checks.check(
    'GC protects the old build and node/deps mapped from server.json runtimeBuildKey for a stable-link process',
    legacyCleanup?.exitCode === 0 &&
      legacyCleanup?.json?.ok === true &&
      legacyBuildEntry?.action === 'protected' &&
      legacyBuildEntry?.reasons.includes('runtime_instance_running') &&
      legacyDepsProtected &&
      legacyNodeProtected &&
      existsSync(legacyBuild.dir) &&
      existsSync(path.join(runtimeRoot, 'deps', legacyDeps)) &&
      existsSync(legacyNode.dir) &&
      !legacyCleanup?.json?.removed?.builds?.includes(legacyBuild.name) &&
      !legacyCleanup?.json?.removed?.deps?.includes(`deps/${legacyDeps}`) &&
      !legacyCleanup?.json?.removed?.nodes?.includes(`node/${legacyNode.key}`) &&
      pathLinkTarget(scenario.home, 'runtime/current') === activeName &&
      existsSync(path.join(runtimeRoot, activeName)),
    {
      exitCode: legacyCleanup?.exitCode,
      build: legacyBuildEntry,
      deps: legacyDepsEntry,
      node: legacyNodeEntry,
    },
  );

  // Running server + mismatched local token: CLI cannot verify identity, so
  // install/upgrade refuse before touching upgrade.json, links or server.json.
  const tokenPath = path.join(scenario.home, 'token');
  const originalTokenBytes = readFileSync(tokenPath);
  const stateBeforeUnauthorized = {
    upgrade: readFileSync(path.join(runtimeRoot, 'upgrade.json'), 'utf8'),
    serverJson: readFileSync(serverJsonPath, 'utf8'),
    current: pathLinkTarget(scenario.home, 'runtime/current'),
    nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    runtime: JSON.stringify(snapshotRuntimeShallow(scenario.home)),
  };
  let unauthorizedInstall;
  let unauthorizedUpgrade;
  try {
    writeFileSync(tokenPath, 'wrong-token-for-acceptance\n', { mode: 0o600 });
    unauthorizedInstall = scenario.runWrapper(wrapper, ['install', archiveRoot, '--json'], { cwd: scenario.dir });
    unauthorizedUpgrade = scenario.runWrapper(wrapper, ['upgrade', archiveRoot, '--json'], { cwd: scenario.dir });
  } finally {
    writeFileSync(tokenPath, originalTokenBytes, { mode: 0o600 });
  }
  const stateAfterUnauthorized = {
    upgrade: readFileSync(path.join(runtimeRoot, 'upgrade.json'), 'utf8'),
    serverJson: readFileSync(serverJsonPath, 'utf8'),
    current: pathLinkTarget(scenario.home, 'runtime/current'),
    nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    runtime: JSON.stringify(snapshotRuntimeShallow(scenario.home)),
  };
  const statusAfterUnauthorized = scenario.runWrapper(wrapper, ['status', '--json'], { cwd: scenario.dir });
  checks.check(
    'unauthorized install/upgrade reject with identity_unverified, leave state unchanged and keep the old server running',
    unauthorizedInstall?.exitCode === 1 &&
      unauthorizedInstall?.json?.ok === false &&
      unauthorizedInstall?.json?.code === 'server_running' &&
      unauthorizedInstall?.json?.reason === 'identity_unverified' &&
      unauthorizedUpgrade?.exitCode === 1 &&
      unauthorizedUpgrade?.json?.ok === false &&
      unauthorizedUpgrade?.json?.code === 'server_running' &&
      unauthorizedUpgrade?.json?.reason === 'identity_unverified' &&
      JSON.stringify(stateAfterUnauthorized) === JSON.stringify(stateBeforeUnauthorized) &&
      isAlive(serverPid) &&
      statusAfterUnauthorized.exitCode === 0 &&
      statusAfterUnauthorized.json?.running === true &&
      statusAfterUnauthorized.json?.pid === serverPid &&
      statusAfterUnauthorized.json?.buildKey === templateManifest.buildKey,
    {
      install: { exitCode: unauthorizedInstall?.exitCode, json: unauthorizedInstall?.json },
      upgrade: { exitCode: unauthorizedUpgrade?.exitCode, json: unauthorizedUpgrade?.json },
      stateChanged: JSON.stringify(stateAfterUnauthorized) !== JSON.stringify(stateBeforeUnauthorized),
    },
  );

  // Archive integrity is enforced by install/upgrade before any state write.
  const tamperedRoot = path.join(scenario.dir, '归档 目录', 'S5 篡改');
  cloneDir(archiveRoot, tamperedRoot);
  writeFileSync(
    path.join(tamperedRoot, 'server', 'src', 'index.ts'),
    `${readFileSync(path.join(tamperedRoot, 'server', 'src', 'index.ts'), 'utf8')}// tampered\n`,
  );
  const stateBeforeIntegrity = JSON.stringify(snapshotRuntimeShallow(scenario.home));
  const tamperedInstall = scenario.runWrapper(wrapper, ['install', tamperedRoot, '--json'], { cwd: scenario.dir });
  const stateAfterIntegrity = JSON.stringify(snapshotRuntimeShallow(scenario.home));
  checks.check(
    'tampered archive fails SHA256SUMS check with exit 1 and leaves runtime state unchanged',
    tamperedInstall.exitCode === 1 &&
      tamperedInstall.json?.ok === false &&
      tamperedInstall.json?.code === 'archive_integrity_failed' &&
      tamperedInstall.json?.reason === 'checksum_mismatch' &&
      stateAfterIntegrity === stateBeforeIntegrity,
    { exitCode: tamperedInstall.exitCode, json: tamperedInstall.json },
  );
  rmSync(path.join(tamperedRoot, 'SHA256SUMS'), { force: true });
  const missingSumsInstall = scenario.runWrapper(wrapper, ['install', tamperedRoot, '--json'], { cwd: scenario.dir });
  checks.check(
    'archive without SHA256SUMS fails with sums_missing and leaves runtime state unchanged',
    missingSumsInstall.exitCode === 1 &&
      missingSumsInstall.json?.ok === false &&
      missingSumsInstall.json?.code === 'archive_integrity_failed' &&
      missingSumsInstall.json?.reason === 'sums_missing' &&
      JSON.stringify(snapshotRuntimeShallow(scenario.home)) === stateBeforeIntegrity,
    { exitCode: missingSumsInstall.exitCode, json: missingSumsInstall.json },
  );
  rmSync(tamperedRoot, { recursive: true, force: true });

  // Outside explicit home/stage stays untouched.
  const outsideFile = path.join(scenario.dir, 'outside-keep.txt');
  writeFileSync(outsideFile, 'keep\n');
  checks.check(
    'GC did not touch files outside the isolated home',
    existsSync(outsideFile) && existsSync(archiveRoot) && existsSync(path.join(template, '.hermit-stage.json')),
  );

  refChild.kill('SIGTERM');
  nodeRefChild.kill('SIGTERM');
  const stop = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check('scenario5 final stop exit 0', stop.exitCode === 0 && stop.json?.stopped === true);
  await scenario.waitExit(serverPid).catch(() => {});
  const serviceUninstall = scenario.runWrapper(wrapper, ['service', 'uninstall', '--json'], { env: serviceEnv });
  checks.check(
    'scenario5 service uninstall cleans isolated plist',
    serviceUninstall.exitCode === 0 && serviceUninstall.json?.state === 'not_installed' && !existsSync(servicePlist),
    { exitCode: serviceUninstall.exitCode, state: serviceUninstall.json?.state },
  );
  await scenario.snapshotLogs(evidenceDir, 'scenario5-logs');
  return {
    service: {
      label: expectedServiceLabel,
      install: scenario.record(serviceInstall),
      uninstall: scenario.record(serviceUninstall),
    },
    dryRun: scenario.record(dry),
    cleanup: scenario.record(real),
    deferred: afterByName(busyBuild.name),
    protectedBuilds: entriesAfter.filter((entry) => entry.kind === 'build' && entry.action === 'protected'),
    lockBusy: scenario.record(lockBusy),
    opsBusy: scenario.record(opsBusy),
    snapshotUnavailable: scenario.record(snapshotUnavailable),
    performance: {
      dryRunDecisionMs: dry.json?.decisionMs,
      dryRunDurationMs: dry.json?.durationMs,
      decisionMs: realJson?.decisionMs,
      durationMs: realJson?.durationMs,
    },
    artifacts: {
      activeBuild: activeName,
      removed: realJson?.removed,
      counts: realJson?.counts,
      freedBytes: realJson?.freedBytes,
    },
  };
}

async function scenario6({ scenario, template, templateManifest, checks, evidenceDir, realService }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const archiveRoot = cloneTemplate(template, scenario, 'S6 真实');
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  checks.check('scenario6 install exit 0', install.exitCode === 0 && install.json?.ok === true);
  const wrapper = scenario.installWrapper;
  const start = scenario.runWrapper(wrapper, ['start', '--json'], { cwd: scenario.dir });
  checks.check('scenario6 start exit 0', start.exitCode === 0 && start.json?.ok === true);
  const pid = start.json.pid;
  scenario.trackedPids.add(pid);
  await scenario.waitRunning(pid);
  await scenario.readToken();

  const realAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const listRealAgents = () => {
    try {
      return existsSync(realAgentsDir) ? readdirSync(realAgentsDir).sort() : [];
    } catch {
      return [];
    }
  };
  const realAgentsBefore = listRealAgents();
  const fakeServiceBin = path.join(scenario.dir, 'fake-service-bin');
  const fakeLaunchctlState = path.join(scenario.dir, 'fake-launchctl.state');
  const fakeLaunchctlLog = path.join(scenario.dir, 'fake-launchctl.log');
  writeFakeLaunchctl(fakeServiceBin, fakeLaunchctlState);
  const isolatedLaunchAgents = path.join(scenario.dir, 'isolated-launch-agents');
  const serviceEnv = {
    ...scenario.env,
    PATH: `${fakeServiceBin}${path.delimiter}${scenario.env.PATH ?? ''}`,
    HERMIT_SERVICE_LAUNCH_AGENTS_DIR: isolatedLaunchAgents,
    FAKE_LAUNCHCTL_STATE: fakeLaunchctlState,
    FAKE_LAUNCHCTL_LOG: fakeLaunchctlLog,
  };
  const expectedLabel = `dev.hermitai.server.${createHash('sha256')
    .update(path.resolve(scenario.home))
    .digest('hex')
    .slice(0, 8)}`;
  const statusBefore = scenario.runWrapper(wrapper, ['service', 'status', '--json'], { env: serviceEnv });
  const installService = scenario.runWrapper(wrapper, ['service', 'install', '--json'], { env: serviceEnv });
  const plist = path.join(isolatedLaunchAgents, `${expectedLabel}.plist`);
  const statusAfter = scenario.runWrapper(wrapper, ['service', 'status', '--json'], { env: serviceEnv });
  const plistExisted = existsSync(plist);
  const plistMode = plistExisted ? fileMode(plist) : null;
  const plistTextBeforeUninstall = plistExisted ? readFileSync(plist, 'utf8') : '';
  const uninstallService = scenario.runWrapper(wrapper, ['service', 'uninstall', '--json'], { env: serviceEnv });
  const statusFinal = scenario.runWrapper(wrapper, ['service', 'status', '--json'], { env: serviceEnv });
  const realAgentsAfter = listRealAgents();
  checks.check(
    'fake manager service lifecycle is isolated to temp root and never touches real LaunchAgents',
    statusBefore.exitCode === 0 &&
      statusBefore.json?.state === 'not_installed' &&
      installService.exitCode === 0 &&
      installService.json?.state === 'installed_enabled' &&
      installService.json?.label === expectedLabel &&
      installService.json?.handoverDeferred === true &&
      plistExisted &&
      plistMode === 0o600 &&
      plistTextBeforeUninstall.includes(expectedLabel) &&
      !plistTextBeforeUninstall.includes(scenario.token ?? '\u0000') &&
      statusAfter.json?.state === 'installed_enabled' &&
      uninstallService.exitCode === 0 &&
      uninstallService.json?.state === 'not_installed' &&
      !existsSync(plist) &&
      statusFinal.json?.state === 'not_installed' &&
      existsSync(fakeLaunchctlLog) &&
      readFileSync(fakeLaunchctlLog, 'utf8').includes('bootstrap') &&
      JSON.stringify(realAgentsBefore) === JSON.stringify(realAgentsAfter) &&
      !existsSync(path.join(realAgentsDir, `${expectedLabel}.plist`)),
    {
      install: installService.json,
      uninstall: uninstallService.json,
      statusBefore: statusBefore.json,
      statusAfter: statusAfter.json,
      statusFinal: statusFinal.json,
      plistExisted,
      plistMode,
      plistTextIncludesLabel: plistTextBeforeUninstall.includes(expectedLabel),
      plistIncludesToken: Boolean(scenario.token && plistTextBeforeUninstall.includes(scenario.token)),
      launchctlLogExists: existsSync(fakeLaunchctlLog),
      launchctlLog: existsSync(fakeLaunchctlLog) ? readFileSync(fakeLaunchctlLog, 'utf8') : '',
      realAgentsChanged: JSON.stringify(realAgentsBefore) !== JSON.stringify(realAgentsAfter),
    },
  );

  const stop = scenario.runWrapper(wrapper, ['stop', '--json']);
  checks.check('scenario6 stop exit 0', stop.exitCode === 0 && stop.json?.stopped === true);
  await scenario.waitExit(pid).catch(() => {});

  let realServiceEvidence = { skipped: true, note: '未传 --real-service，默认只运行 fake manager 不写系统 launchd' };
  if (realService) {
    checks.check('--real-service requires macOS', process.platform === 'darwin', { platform: process.platform });
    const realEvidenceDir = path.join(evidenceDir, 'real-service');
    const realScript = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'scripts', 'verify-service-launchagent.mjs'),
        '--real-service',
        '--evidence-dir',
        realEvidenceDir,
      ],
      { cwd: repoRoot, env: cleanEnv(), encoding: 'utf8', timeout: 420_000, maxBuffer: 16 * 1024 * 1024 },
    );
    let realSummary = null;
    try {
      const candidates = [];
      const stack = [realEvidenceDir];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!existsSync(current)) continue;
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (entry.name === 'report.json') candidates.push(full);
        }
      }
      candidates.sort();
      if (candidates.length > 0) {
        realSummary = readJson(candidates[candidates.length - 1]);
      }
    } catch {
      realSummary = null;
    }
    checks.check(
      'isolated real macOS LaunchAgent lifecycle passes with source script',
      realScript.status === 0 && realSummary?.ok === true,
      {
        exitCode: realScript.status,
        stdoutTail: String(realScript.stdout ?? '').slice(-600),
        stderrTail: String(realScript.stderr ?? '').slice(-600),
        summaryOk: realSummary?.ok,
      },
    );
    realServiceEvidence = {
      skipped: false,
      exitCode: realScript.status,
      stdoutTail: String(realScript.stdout ?? '').slice(-800),
      summary: realSummary,
    };
  }
  return {
    fakeManager: {
      label: expectedLabel,
      statusBefore: scenario.record(statusBefore),
      install: scenario.record(installService),
      statusAfter: scenario.record(statusAfter),
      uninstall: scenario.record(uninstallService),
      statusFinal: scenario.record(statusFinal),
      realAgentsBefore,
      realAgentsAfter,
      fakeLaunchctlCalls: existsSync(fakeLaunchctlLog) ? readFileSync(fakeLaunchctlLog, 'utf8').trim().split('\n') : [],
      isolatedPlist: sanitizeValue(
        { existed: true, mode: 0o600, path: '<ISOLATED>' },
        scenario.secrets,
        scenario.replacements,
      ),
    },
    realService: realServiceEvidence,
    stop: scenario.record(stop),
  };
}

function parseJsonlFile(file) {
  if (!existsSync(file)) return [];
  const lines = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      /* ignore a torn line */
    }
  }
  return lines;
}

function roleLogNames(logsDir, role) {
  if (!existsSync(logsDir)) return [];
  const prefix = `${role}-`;
  return readdirSync(logsDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.jsonl'))
    .sort();
}

function allRoleLogNames(logsDir) {
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir)
    .filter((name) => /^(api|supervisor|runner)-.*\.jsonl(\..+)?$/.test(name))
    .sort();
}

async function scenario7({ scenario, template, templateManifest, checks, evidenceDir }) {
  prewarmRuntimeCache(scenario, template, templateManifest);
  const archiveRoot = cloneTemplate(template, scenario);
  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest);
  const wrapper = scenario.installWrapper;
  checks.check('install exit 0', install.exitCode === 0 && install.json?.ok === true);
  rmSync(archiveRoot, { recursive: true, force: true });

  const logsDir = path.join(scenario.home, 'logs');
  const supervisedEnv = { ...scenario.env, HERMIT_SUPERVISOR: '1', HERMIT_RUNNER_STORAGE: '1' };
  const runWithEnv = (env, args, options = {}) =>
    scenario.runWrapper(wrapper, args, { cwd: scenario.dir, ...options, env });
  const runSupervised = (args, options = {}) => runWithEnv(supervisedEnv, args, options);

  const start = runSupervised(['start', '--json'], { timeout: 120_000 });
  checks.check(
    'supervised start exit 0',
    start.exitCode === 0 && start.json?.ok === true && start.json?.mode === 'spawned',
    {
      exitCode: start.exitCode,
      mode: start.json?.mode,
      stderrTail: start.stderr.trim().slice(-400),
    },
  );
  const supervisorPid = start.json.pid;
  checks.check('supervisor pid alive', Number.isInteger(supervisorPid) && isAlive(supervisorPid), {
    pid: supervisorPid,
  });
  scenario.trackedPids.add(supervisorPid);
  const initialHealth = await scenario.waitRunning(supervisorPid);
  await scenario.readToken();
  const health = await waitFor(
    async () => {
      const current = await scenario.health();
      return current.api?.available === true && Number.isInteger(current.api?.pid) ? current : false;
    },
    30_000,
    'supervised API ready',
  );
  const apiPid = health.api.pid;
  checks.check(
    'supervised api pid alive and distinct from supervisor',
    Number.isInteger(apiPid) && apiPid !== supervisorPid && isAlive(apiPid),
    { supervisorPid, apiPid },
  );
  scenario.trackedPids.add(apiPid);

  const token = await scenario.readToken();
  const tokenFile = path.join(scenario.home, 'token');
  if (scenario.platform !== 'win32') {
    checks.check('token file mode 0600', fileMode(tokenFile) === 0o600, { mode: fileMode(tokenFile) });
  }
  checks.check(
    'supervised health keeps legacy top-level fields',
    health.ok === true &&
      health.app === 'hermit' &&
      health.pid === supervisorPid &&
      health.port === scenario.port &&
      health.buildId === `desktop@${templateManifest.version}` &&
      health.runtimeBuildKey === templateManifest.buildKey &&
      health.runtimeLauncher === 'node' &&
      health.runtimePlatform === scenario.platform &&
      health.runtimeArch === scenario.arch &&
      typeof health.bootId === 'string' &&
      health.bootId.length > 0 &&
      typeof health.startedAt === 'string' &&
      health.owner === 'cli' &&
      typeof health.logFile === 'string' &&
      health.tokenRequired === true,
    {
      pid: health.pid,
      buildId: health.buildId,
      runtimeBuildKey: health.runtimeBuildKey,
      launcher: health.runtimeLauncher,
      bootId: health.bootId,
      owner: health.owner,
    },
  );
  checks.check(
    'supervised health exposes supervisor and api records',
    health.supervisor?.pid === supervisorPid &&
      typeof health.supervisor?.bootId === 'string' &&
      health.supervisor.bootId === health.bootId &&
      typeof health.supervisor?.buildKey === 'string' &&
      health.supervisor.buildKey.length > 0 &&
      health.api?.pid === apiPid &&
      health.api.available === true &&
      typeof health.api.bootId === 'string' &&
      health.api.bootId.length > 0 &&
      typeof health.api.buildKey === 'string' &&
      health.api.buildKey.length > 0,
    { supervisor: health.supervisor, api: health.api },
  );

  const instance = readJson(path.join(scenario.home, 'server.json'));
  checks.check(
    'server.json keeps legacy top-level fields under supervisor',
    instance.app === 'hermit' &&
      instance.pid === supervisorPid &&
      instance.port === scenario.port &&
      instance.version === templateManifest.version &&
      instance.buildId === `desktop@${templateManifest.version}` &&
      instance.runtimeBuildKey === templateManifest.buildKey &&
      instance.runtimeLauncher === 'node' &&
      instance.runtimePlatform === scenario.platform &&
      instance.runtimeArch === scenario.arch &&
      typeof instance.bootId === 'string' &&
      instance.bootId === health.bootId &&
      typeof instance.startedAt === 'string' &&
      instance.owner === 'cli' &&
      typeof instance.logFile === 'string' &&
      instance.logFile === health.logFile,
    {
      pid: instance.pid,
      buildId: instance.buildId,
      runtimeBuildKey: instance.runtimeBuildKey,
      bootId: instance.bootId,
      owner: instance.owner,
    },
  );
  checks.check(
    'server.json carries supervisor and api records',
    instance.supervisor?.pid === supervisorPid &&
      instance.supervisor?.bootId === health.supervisor.bootId &&
      instance.supervisor?.buildKey === health.supervisor.buildKey &&
      instance.api?.pid === apiPid &&
      instance.api?.bootId === health.api.bootId &&
      instance.api?.buildKey === health.api.buildKey,
    { supervisor: instance.supervisor, api: instance.api },
  );

  const supervisorCommand = processCommand(supervisorPid);
  const apiCommand = processCommand(apiPid);
  const expectedNode = `runtime/node/${templateManifest.nodeKey}/bin/${scenario.platform === 'win32' ? 'node.exe' : 'node'} --import tsx`;
  checks.check(
    'supervisor command line uses node launcher and supervisor role',
    supervisorCommand.includes(expectedNode) &&
      supervisorCommand.includes('/server/src/index.ts') &&
      supervisorCommand.includes('--role=supervisor'),
    { expectedNode, commandTail: supervisorCommand.slice(-240) },
  );
  checks.check(
    'api command line runs roles/api-main with api role',
    apiCommand.includes(expectedNode) &&
      apiCommand.includes('/server/src/roles/api-main.ts') &&
      apiCommand.includes('--role=api'),
    { expectedNode, commandTail: apiCommand.slice(-240) },
  );

  const rootPage = await scenario.http('/');
  checks.check(
    'supervised browser GET / returns 200 Web UI',
    rootPage.status === 200 &&
      (rootPage.headers['content-type'] ?? '').includes('text/html') &&
      rootPage.text.includes('id="root"'),
    { status: rootPage.status, contentType: rootPage.headers['content-type'] },
  );
  const unauthorized = await scenario.http('/api/health');
  checks.check('supervised API without token is refused', unauthorized.status === 401, {
    status: unauthorized.status,
  });
  const authorized = await scenario.http('/api/health', { auth: true });
  checks.check(
    'supervised API with Bearer token returns health',
    authorized.status === 200 &&
      authorized.json?.pid === supervisorPid &&
      authorized.json?.api?.pid === apiPid &&
      authorized.json?.api?.available === true,
    { status: authorized.status, pid: authorized.json?.pid, api: authorized.json?.api },
  );
  const authorizedMeta = await scenario.http('/api/meta', { auth: true });
  checks.check(
    'supervised API with Bearer token returns meta through proxy',
    authorizedMeta.status === 200 && authorizedMeta.json?.capabilities?.includes('server_stop') === true,
    { status: authorizedMeta.status },
  );

  await waitFor(
    () =>
      roleLogNames(logsDir, 'supervisor').length > 0 &&
      roleLogNames(logsDir, 'api').length > 0 &&
      existsSync(path.join(logsDir, 'last-run.json')),
    15_000,
    'supervised role logs and last-run marker',
  );
  const supervisorLogFiles = roleLogNames(logsDir, 'supervisor');
  const apiLogFiles = roleLogNames(logsDir, 'api');
  const supervisorLines = supervisorLogFiles.flatMap((name) => parseJsonlFile(path.join(logsDir, name)));
  const apiLines = apiLogFiles.flatMap((name) => parseJsonlFile(path.join(logsDir, name)));
  checks.check(
    'supervisor role log records supervisor_started',
    supervisorLines.some(
      (line) =>
        line.msg === 'supervisor_started' &&
        line.bindings?.role === 'supervisor' &&
        line.bindings?.bootId === health.supervisor.bootId &&
        line.bindings?.pid === supervisorPid,
    ),
    { files: supervisorLogFiles, messages: supervisorLines.slice(0, 8).map((line) => line.msg) },
  );
  checks.check(
    'api role log records server_started',
    apiLines.some(
      (line) =>
        line.msg === 'server_started' &&
        line.bindings?.role === 'api' &&
        line.bindings?.bootId === health.api.bootId &&
        line.bindings?.pid === apiPid &&
        line.bindings?.supervisorBootId === health.supervisor.bootId,
    ),
    { files: apiLogFiles, messages: apiLines.slice(0, 8).map((line) => line.msg) },
  );
  const resolvedMarker = await waitFor(
    () => {
      const file = path.join(logsDir, 'last-run.json');
      return existsSync(file) ? readJson(file) : false;
    },
    10_000,
    'last-run marker readable',
  );
  checks.check(
    'last-run marker tracks the supervised API boot',
    resolvedMarker.pid === apiPid &&
      resolvedMarker.bootId === health.api.bootId &&
      resolvedMarker.supervisorBootId === health.supervisor.bootId &&
      resolvedMarker.buildId === `desktop@${templateManifest.version}`,
    { marker: resolvedMarker },
  );
  checks.check(
    'supervised start logs cli_start with supervisor pid',
    (await scenario.desktopEvents()).some(
      (event) => event.msg === 'cli_start' && event.data?.ok === true && event.data?.pid === supervisorPid,
    ),
  );

  const stop = runSupervised(['stop', '--json']);
  checks.check(
    'supervised stop exit 0 API',
    stop.exitCode === 0 && stop.json?.stopped === true && stop.json?.method === 'api',
    {
      exitCode: stop.exitCode,
      method: stop.json?.method,
      code: stop.json?.code,
      reason: stop.json?.reason,
      stderrTail: stop.stderr.trim().slice(-300),
    },
  );
  await scenario.waitExit(supervisorPid);
  await waitFor(() => !isAlive(apiPid), 15_000, 'supervised api exit');
  const stoppedStatus = await scenario.status();
  checks.check('status after supervised stop', stoppedStatus.exitCode === 1 && stoppedStatus.json?.running === false, {
    exitCode: stoppedStatus.exitCode,
    running: stoppedStatus.json?.running,
  });
  await waitFor(
    () => parseJsonlFile(path.join(logsDir, supervisorLogFiles[0])).some((line) => line.msg === 'supervisor_stopped'),
    10_000,
    'supervisor_stopped log event',
  );
  checks.check(
    'supervised stop logs cli_stop and supervisor_stopped',
    parseJsonlFile(path.join(logsDir, supervisorLogFiles[0])).some((line) => line.msg === 'supervisor_stopped') &&
      parseJsonlFile(path.join(logsDir, apiLogFiles[0])).some((line) => line.msg === 'server_stopped') &&
      (await scenario.desktopEvents()).some(
        (event) =>
          event.msg === 'cli_stop' &&
          event.data?.ok === true &&
          event.data?.method === 'api' &&
          event.data?.pid === supervisorPid,
      ),
    { supervisorLogFiles, apiLogFiles },
  );

  // F2a explicitly off: even with F1 on (and a prior supervised boot), the
  // legacy single-process layout must come up without spawning Supervisor/API.
  const legacyEnv = { ...scenario.env, HERMIT_SUPERVISOR: '0', HERMIT_RUNNER_STORAGE: '1' };
  const roleLogsBeforeLegacy = allRoleLogNames(logsDir);
  const legacyStart = runWithEnv(legacyEnv, ['start', '--json'], { timeout: 120_000 });
  checks.check(
    'legacy start exit 0 with F2a off',
    legacyStart.exitCode === 0 && legacyStart.json?.ok === true && legacyStart.json?.mode === 'spawned',
    { exitCode: legacyStart.exitCode, mode: legacyStart.json?.mode, stderrTail: legacyStart.stderr.trim().slice(-400) },
  );
  const legacyPid = legacyStart.json.pid;
  checks.check(
    'legacy pid alive and distinct from supervisor',
    Number.isInteger(legacyPid) && legacyPid !== supervisorPid && isAlive(legacyPid),
    { pid: legacyPid, supervisorPid },
  );
  scenario.trackedPids.add(legacyPid);
  await scenario.readToken();
  const legacyHealth = await scenario.waitRunning(legacyPid);
  checks.check(
    'legacy health keeps old layout fields without supervisor/api',
    legacyHealth.ok === true &&
      legacyHealth.app === 'hermit' &&
      legacyHealth.pid === legacyPid &&
      legacyHealth.port === scenario.port &&
      legacyHealth.buildId === `desktop@${templateManifest.version}` &&
      legacyHealth.runtimeBuildKey === templateManifest.buildKey &&
      legacyHealth.runtimeLauncher === 'node' &&
      legacyHealth.runtimePlatform === scenario.platform &&
      legacyHealth.runtimeArch === scenario.arch &&
      typeof legacyHealth.bootId === 'string' &&
      legacyHealth.bootId.length > 0 &&
      legacyHealth.owner === 'cli' &&
      typeof legacyHealth.logFile === 'string' &&
      legacyHealth.supervisor === undefined &&
      legacyHealth.api === undefined,
    {
      pid: legacyHealth.pid,
      bootId: legacyHealth.bootId,
      supervisor: legacyHealth.supervisor,
      api: legacyHealth.api,
    },
  );
  const legacyInstance = readJson(path.join(scenario.home, 'server.json'));
  checks.check(
    'legacy server.json keeps old layout fields without supervisor/api',
    legacyInstance.app === 'hermit' &&
      legacyInstance.pid === legacyPid &&
      legacyInstance.port === scenario.port &&
      legacyInstance.buildId === `desktop@${templateManifest.version}` &&
      legacyInstance.runtimeBuildKey === templateManifest.buildKey &&
      legacyInstance.runtimeLauncher === 'node' &&
      legacyInstance.bootId === legacyHealth.bootId &&
      legacyInstance.owner === 'cli' &&
      legacyInstance.supervisor === undefined &&
      legacyInstance.api === undefined,
    {
      pid: legacyInstance.pid,
      buildId: legacyInstance.buildId,
      supervisor: legacyInstance.supervisor,
      api: legacyInstance.api,
    },
  );
  const legacyCommand = processCommand(legacyPid);
  checks.check(
    'legacy launcher still passes --role=supervisor and entry dispatch falls back',
    legacyCommand.includes(expectedNode) &&
      legacyCommand.includes('/server/src/index.ts') &&
      legacyCommand.includes('--role=supervisor') &&
      legacyCommand.includes(`/server/src/index.ts`),
    { commandTail: legacyCommand.slice(-240) },
  );
  const roleLogsAfterLegacy = allRoleLogNames(logsDir);
  checks.check(
    'F2a off creates no new role log files',
    JSON.stringify(roleLogsAfterLegacy) === JSON.stringify(roleLogsBeforeLegacy),
    { before: roleLogsBeforeLegacy, after: roleLogsAfterLegacy },
  );
  const legacyMarker = readJson(path.join(logsDir, 'last-run.json'));
  checks.check(
    'legacy last-run marker follows the single process without supervisorBootId',
    legacyMarker.pid === legacyPid &&
      legacyMarker.bootId === legacyHealth.bootId &&
      legacyMarker.supervisorBootId === undefined,
    { marker: legacyMarker },
  );
  const legacyStop = runWithEnv(legacyEnv, ['stop', '--json']);
  checks.check(
    'legacy stop exit 0 API',
    legacyStop.exitCode === 0 && legacyStop.json?.stopped === true && legacyStop.json?.method === 'api',
    { exitCode: legacyStop.exitCode, method: legacyStop.json?.method, reason: legacyStop.json?.reason },
  );
  await scenario.waitExit(legacyPid);
  const legacyStoppedStatus = await scenario.status();
  checks.check(
    'status after legacy stop',
    legacyStoppedStatus.exitCode === 1 && legacyStoppedStatus.json?.running === false,
    { exitCode: legacyStoppedStatus.exitCode },
  );
  await scenario.snapshotLogs(evidenceDir, 'scenario7-logs');

  return {
    checks: checks.checks,
    install: scenario.record(install),
    start: scenario.record(start),
    health: sanitizeValue(health, scenario.secrets, scenario.replacements),
    initialHealth: sanitizeValue(initialHealth, scenario.secrets, scenario.replacements),
    serverJson: sanitizeValue(instance, scenario.secrets, scenario.replacements),
    commandLines: {
      supervisor: sanitizeValue(supervisorCommand, scenario.secrets, scenario.replacements),
      api: sanitizeValue(apiCommand, scenario.secrets, scenario.replacements),
      legacy: sanitizeValue(legacyCommand, scenario.secrets, scenario.replacements),
    },
    roleLogs: {
      supervisor: {
        files: supervisorLogFiles,
        messages: supervisorLines.slice(0, 30).map((line) => line.msg),
        events: supervisorLines.map((line) => line.msg),
      },
      api: {
        files: apiLogFiles,
        messages: apiLines.slice(0, 30).map((line) => line.msg),
        events: apiLines.map((line) => line.msg),
      },
    },
    lastRunMarker: sanitizeValue(resolvedMarker, scenario.secrets, scenario.replacements),
    web: {
      rootStatus: rootPage.status,
      unauthorizedHealthStatus: unauthorized.status,
      authorizedHealthStatus: authorized.status,
      authorizedMetaStatus: authorizedMeta.status,
    },
    tokenFile: { exists: true, tokenLength: token.length },
    stop: scenario.record(stop),
    statusAfterStop: scenario.record(stoppedStatus),
    legacy: {
      start: scenario.record(legacyStart),
      health: sanitizeValue(legacyHealth, scenario.secrets, scenario.replacements),
      serverJson: sanitizeValue(legacyInstance, scenario.secrets, scenario.replacements),
      lastRunMarker: sanitizeValue(legacyMarker, scenario.secrets, scenario.replacements),
      roleLogsUnchanged: JSON.stringify(roleLogsAfterLegacy) === JSON.stringify(roleLogsBeforeLegacy),
      stop: scenario.record(legacyStop),
      statusAfterStop: scenario.record(legacyStoppedStatus),
    },
  };
}

function runtimeTempEntries(runtimeRoot) {
  const out = [];
  const walk = (dir, relative) => {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const rel = relative ? `${relative}/${name}` : name;
      if (name.startsWith('.tmp-')) out.push(rel);
      const full = path.join(dir, name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      if (stats.isDirectory() && !stats.isSymbolicLink()) walk(full, rel);
    }
  };
  walk(runtimeRoot, '');
  return out;
}

function roleMarkerAt(file, role) {
  try {
    return parseRoleMarker(JSON.parse(readFileSync(file, 'utf8')), role);
  } catch {
    return null;
  }
}

async function scenario8({ scenario, template, templateManifest, checks, evidenceDir }) {
  const roleArchive = Boolean(templateManifest.roleKeys);
  const buildId = `desktop@${templateManifest.version}`;
  const legacyAnchorName = `${buildId}-${scenario.platform}-${scenario.arch}-${templateManifest.buildKey}`;
  const runtimeRoot = path.join(scenario.home, 'runtime');

  if (!roleArchive) {
    // F4a off: install the legacy archive and verify the tree stays legacy;
    // then a F4a-on install must refuse it before creating any layout.
    prewarmRuntimeCache(scenario, template, templateManifest);
    const archiveRoot = cloneTemplate(template, scenario);
    const { result: install, wrapper } = installFromArchive(scenario, archiveRoot, templateManifest);
    checks.check('F4a-off install exit 0', install.exitCode === 0 && install.json?.ok === true, {
      exitCode: install.exitCode,
      code: install.json?.code,
      stderrTail: install.stderr.trim().slice(-400),
    });
    checks.check(
      'F4a-off install reports a single-segment legacy anchor',
      install.json?.buildKey === templateManifest.buildKey &&
        install.json?.runtimeDir === `runtime/${legacyAnchorName}` &&
        String(install.json?.runtimeDir).split('/').length === 2,
      { buildKey: install.json?.buildKey, runtimeDir: install.json?.runtimeDir },
    );
    for (const roleDir of ['api', 'web', 'runner', 'roles']) {
      checks.check(`F4a-off install has no runtime/${roleDir}`, !existsSync(path.join(runtimeRoot, roleDir)), {
        roleDir,
      });
    }
    const anchorAbs = path.join(runtimeRoot, legacyAnchorName);
    const anchorMarkerPath = path.join(anchorAbs, '.hermit-runtime.json');
    checks.check(
      'F4a-off anchor has legacy marker and no release manifest',
      existsSync(anchorMarkerPath) && !existsSync(path.join(anchorAbs, RELEASE_MARKER_FILE)),
      {
        anchorMarker: existsSync(anchorMarkerPath),
        releaseManifest: existsSync(path.join(anchorAbs, RELEASE_MARKER_FILE)),
      },
    );
    const anchorMarkerRaw = readJson(anchorMarkerPath);
    checks.check(
      'F4a-off anchor marker keeps legacy fields only',
      parseRuntimeMarker(anchorMarkerRaw) !== null &&
        !('role' in anchorMarkerRaw) &&
        anchorMarkerRaw.buildKey === templateManifest.buildKey &&
        anchorMarkerRaw.depsKey === templateManifest.depsKey &&
        anchorMarkerRaw.buildId === buildId &&
        anchorMarkerRaw.platform === scenario.platform &&
        anchorMarkerRaw.arch === scenario.arch &&
        anchorMarkerRaw.launcher === 'node' &&
        anchorMarkerRaw.nodeKey === templateManifest.nodeKey &&
        anchorMarkerRaw.nodeVersion === templateManifest.nodeVersion,
      { anchorMarker: anchorMarkerRaw },
    );
    checks.check(
      'F4a-off archive carries no release manifest',
      !existsSync(path.join(archiveRoot, RELEASE_MARKER_FILE)),
    );
    checks.check(
      'F4a-off links keep legacy targets',
      pathLinkTarget(scenario.home, 'runtime/current') === legacyAnchorName &&
        pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
      {
        current: pathLinkTarget(scenario.home, 'runtime/current'),
        nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
      },
    );
    const state = readJson(path.join(runtimeRoot, 'upgrade.json'));
    const activeKeys = Object.keys(state.active ?? {}).sort();
    checks.check(
      'F4a-off upgrade.json active is the legacy single anchor with known fields only',
      state.pending === null &&
        state.active?.runtimeDir === `runtime/${legacyAnchorName}` &&
        state.active?.buildKey === templateManifest.buildKey &&
        state.active?.buildId === buildId &&
        state.active?.appVersion === templateManifest.version &&
        state.active?.depsKey === templateManifest.depsKey &&
        state.active?.platform === scenario.platform &&
        state.active?.arch === scenario.arch &&
        JSON.stringify(activeKeys) ===
          JSON.stringify([
            'appVersion',
            'arch',
            'buildId',
            'buildKey',
            'builtAt',
            'depsKey',
            'observedAt',
            'platform',
            'runtimeDir',
          ]),
      { activeKeys, runtimeDir: state.active?.runtimeDir },
    );

    const plainHome = path.join(scenario.dir, '数据 目录', 'home F4a 拒绝');
    const rejectEnv = cleanEnv({
      HERMIT_DESKTOP_HOME: plainHome,
      HERMIT_DESKTOP_PORT: String(scenario.port),
      CLAUDE_CONFIG_DIR: path.join(scenario.dir, 'claude-f4a-reject'),
      CODEX_HOME: path.join(scenario.dir, 'codex-f4a-reject'),
      HERMIT_ROLE_LAYOUT: '1',
    });
    mkdirSync(plainHome, { recursive: true });
    mkdirSync(rejectEnv.CLAUDE_CONFIG_DIR, { recursive: true });
    mkdirSync(rejectEnv.CODEX_HOME, { recursive: true });
    const rejected = invokeWrapper(
      wrapperPathFor(archiveRoot, scenario.platform),
      ['--home', plainHome, '--port', String(scenario.port), 'install', archiveRoot, '--json'],
      { cwd: scenario.dir, env: rejectEnv },
    );
    const rejectedJson = parseJson(rejected.stdout);
    checks.check(
      'F4a-on refuses an archive without roleKeys with role_manifest_missing',
      rejected.status !== 0 &&
        rejectedJson?.ok === false &&
        rejectedJson?.code === 'archive_invalid' &&
        rejectedJson?.reason === 'role_manifest_missing',
      { exitCode: rejected.status, code: rejectedJson?.code, reason: rejectedJson?.reason },
    );
    const plainRuntime = path.join(plainHome, 'runtime');
    checks.check(
      'F4a-on rejection leaves no installed layout',
      !existsSync(path.join(plainRuntime, legacyAnchorName)) &&
        !existsSync(path.join(plainRuntime, 'api')) &&
        !existsSync(path.join(plainRuntime, 'roles')),
    );

    // F4a off with F2a on: identity/health/server.json stay P2a placeholders,
    // activeRelease falls back to the legacy anchor and no gc.lock is created.
    const offEnv = {
      ...scenario.env,
      HERMIT_ROLE_LAYOUT: '0',
      HERMIT_SUPERVISOR: '1',
      HERMIT_RUNNER_STORAGE: '1',
    };
    const runOff = (args, options = {}) =>
      scenario.runWrapper(scenario.installWrapper, args, { cwd: scenario.dir, ...options, env: offEnv });
    const offStart = runOff(['start', '--json'], { timeout: 120_000 });
    checks.check(
      'F4a-off start exit 0 via Supervisor',
      offStart.exitCode === 0 && offStart.json?.ok === true && offStart.json?.mode === 'spawned',
      { exitCode: offStart.exitCode, mode: offStart.json?.mode, stderrTail: offStart.stderr.trim().slice(-400) },
    );
    const offPid = offStart.json.pid;
    checks.check('F4a-off start pid alive', Number.isInteger(offPid) && isAlive(offPid), { pid: offPid });
    scenario.trackedPids.add(offPid);
    await scenario.waitRunning(offPid);
    const offHealthReady = await waitFor(
      async () => {
        const current = await scenario.health();
        return current.api?.available === true && Number.isInteger(current.api?.pid) ? current : false;
      },
      30_000,
      'F4a-off API ready',
    );
    checks.check(
      'F4a-off health keeps the P2a placeholder identity',
      offHealthReady.ok === true &&
        offHealthReady.app === 'hermit' &&
        offHealthReady.pid === offPid &&
        offHealthReady.version === templateManifest.version &&
        offHealthReady.buildId === buildId &&
        offHealthReady.runtimeBuildKey === templateManifest.buildKey &&
        offHealthReady.runtimeLauncher === 'node' &&
        offHealthReady.runtimePlatform === scenario.platform &&
        offHealthReady.runtimeArch === scenario.arch &&
        offHealthReady.supervisor?.pid === offPid &&
        offHealthReady.supervisor?.buildKey === templateManifest.buildKey &&
        offHealthReady.api?.buildKey === templateManifest.buildKey &&
        offHealthReady.api?.buildKey !== templateManifest.roleKeys?.apiBuildKey &&
        Array.isArray(offHealthReady.runners) &&
        offHealthReady.runners.length === 0,
      {
        pid: offHealthReady.pid,
        buildId: offHealthReady.buildId,
        runtimeBuildKey: offHealthReady.runtimeBuildKey,
        supervisor: offHealthReady.supervisor,
        api: offHealthReady.api,
      },
    );
    const offInstance = readJson(path.join(scenario.home, 'server.json'));
    checks.check(
      'F4a-off server.json keeps the P2a placeholder identity',
      offInstance.pid === offPid &&
        offInstance.bootId === offHealthReady.bootId &&
        offInstance.version === templateManifest.version &&
        offInstance.buildId === buildId &&
        offInstance.runtimeBuildKey === templateManifest.buildKey &&
        offInstance.runtimeLauncher === 'node' &&
        offInstance.runtimePlatform === scenario.platform &&
        offInstance.runtimeArch === scenario.arch &&
        offInstance.supervisor?.buildKey === templateManifest.buildKey &&
        offInstance.api?.pid === offHealthReady.api?.pid &&
        offInstance.api?.buildKey === templateManifest.buildKey,
      {
        pid: offInstance.pid,
        buildId: offInstance.buildId,
        runtimeBuildKey: offInstance.runtimeBuildKey,
        supervisor: offInstance.supervisor,
        api: offInstance.api,
      },
    );
    const offState = readJson(path.join(runtimeRoot, 'supervisor.json'));
    const offAnchorAbs = path.join(runtimeRoot, legacyAnchorName);
    checks.check(
      'F4a-off activeRelease uses the legacy anchor layout and no rollbackTarget',
      offState.supervisorBuildKey === templateManifest.buildKey &&
        offState.activeRelease?.releaseAnchor === realpathSync(offAnchorAbs) &&
        offState.activeRelease?.releaseBuildKey === templateManifest.buildKey &&
        offState.activeRelease?.apiDir === realpathSync(offAnchorAbs) &&
        offState.activeRelease?.webDir === path.join(realpathSync(offAnchorAbs), 'web', 'dist') &&
        offState.api?.buildKey === templateManifest.buildKey &&
        offState.api?.rollbackTarget === null,
      {
        supervisorBuildKey: offState.supervisorBuildKey,
        activeRelease: offState.activeRelease,
        api: offState.api,
      },
    );
    const offCommand = processCommand(offPid);
    const offApiCommand = processCommand(offHealthReady.api.pid);
    const offCommandNorm = offCommand.replaceAll('\\', '/');
    const offApiCommandNorm = offApiCommand.replaceAll('\\', '/');
    const offExpectedNode = `runtime/node/${templateManifest.nodeKey}/bin/${scenario.platform === 'win32' ? 'node.exe' : 'node'} --import tsx`;
    checks.check(
      'F4a-off commands keep the legacy anchor entry and API path',
      offCommandNorm.includes(offExpectedNode) &&
        offCommandNorm.includes(`/runtime/${legacyAnchorName}/server/src/index.ts`) &&
        offCommandNorm.includes('--role=supervisor') &&
        offApiCommandNorm.includes(offExpectedNode) &&
        offApiCommandNorm.includes(`/runtime/${legacyAnchorName}/server/src/roles/api-main.ts`) &&
        offApiCommandNorm.includes('--role=api'),
      {
        supervisorTail: offCommand.slice(-240),
        apiTail: offApiCommand.slice(-240),
      },
    );
    checks.check(
      'F4a-off creates no gc.lock and no role directories',
      !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')) &&
        !existsSync(path.join(runtimeRoot, 'api')) &&
        !existsSync(path.join(runtimeRoot, 'web')) &&
        !existsSync(path.join(runtimeRoot, 'roles')),
    );
    const offLogFile = path.join(scenario.home, 'logs', `supervisor-${offHealthReady.bootId}.jsonl`);
    await waitFor(
      () => existsSync(offLogFile) && parseJsonlFile(offLogFile).some((line) => line.msg === 'supervisor_started'),
      10_000,
      'F4a-off supervisor_started log',
    );
    const offStarted = parseJsonlFile(offLogFile).find((line) => line.msg === 'supervisor_started');
    checks.check(
      'F4a-off supervisor log keeps placeholder keys and b_legacy path',
      offStarted?.data?.activeReleasePath === 'b_legacy' &&
        offStarted?.data?.supervisorBuildKey === templateManifest.buildKey &&
        offStarted?.data?.releaseBuildKey === templateManifest.buildKey &&
        offStarted?.data?.apiBuildKey === templateManifest.buildKey &&
        parseJsonlFile(offLogFile).every((line) => line.msg !== 'gc_lock_acquired'),
      { started: offStarted?.data },
    );
    const offStop = runOff(['stop', '--json']);
    checks.check(
      'F4a-off stop exit 0 API',
      offStop.exitCode === 0 && offStop.json?.stopped === true && offStop.json?.method === 'api',
      {
        exitCode: offStop.exitCode,
        method: offStop.json?.method,
        code: offStop.json?.code,
        reason: offStop.json?.reason,
      },
    );
    await scenario.waitExit(offPid);
    if (Number.isInteger(offHealthReady.api?.pid)) {
      await waitFor(() => !isAlive(offHealthReady.api.pid), 15_000, 'F4a-off API exit');
    }
    checks.check(
      'F4a-off stop leaves no gc.lock and removes server.json',
      !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')) && !existsSync(path.join(scenario.home, 'server.json')),
    );

    checks.check('F4a-off install leaves no temp dirs', runtimeTempEntries(runtimeRoot).length === 0, {
      temps: runtimeTempEntries(runtimeRoot),
    });
    await scenario.snapshotLogs(evidenceDir, 'scenario8-off-logs');
    return {
      mode: 'f4a-off',
      install: scenario.record(install),
      anchorName: legacyAnchorName,
      anchorMarker: anchorMarkerRaw,
      upgradeState: state,
      links: {
        current: pathLinkTarget(scenario.home, 'runtime/current'),
        nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
      },
      rejectedF4aOn: {
        exitCode: rejected.status,
        code: rejectedJson?.code ?? null,
        reason: rejectedJson?.reason ?? null,
      },
      runtime: {
        start: scenario.record(offStart),
        health: sanitizeValue(offHealthReady, scenario.secrets, scenario.replacements),
        serverJson: sanitizeValue(offInstance, scenario.secrets, scenario.replacements),
        supervisorState: sanitizeValue(offState, scenario.secrets, scenario.replacements),
        stop: scenario.record(offStop),
        commandLines: {
          supervisor: sanitizeValue(offCommand, scenario.secrets, scenario.replacements),
          api: sanitizeValue(offApiCommand, scenario.secrets, scenario.replacements),
        },
        supervisorStarted: sanitizeValue(offStarted?.data ?? null, scenario.secrets, scenario.replacements),
      },
      wrapper,
    };
  }

  const roleKeys = templateManifest.roleKeys;
  const f4aEnv = {
    ...scenario.env,
    HERMIT_ROLE_LAYOUT: '1',
    HERMIT_SUPERVISOR: '1',
    HERMIT_RUNNER_STORAGE: '1',
  };
  const runF4a = (args, options = {}) =>
    scenario.runWrapper(scenario.installWrapper, args, { cwd: scenario.dir, ...options, env: options.env ?? f4aEnv });
  const expectedRelease = createReleaseManifest({
    buildId,
    appVersion: templateManifest.version,
    builtAt: templateManifest.builtAt,
    platform: scenario.platform,
    arch: scenario.arch,
    roleKeys,
    depsKey: templateManifest.depsKey,
    nodeKey: templateManifest.nodeKey,
    runnerPresent: existsSync(path.join(template, 'server', 'src', 'roles', 'runner-main.ts')),
  });
  checks.check(
    'F4a archive manifest carries consistent role keys',
    Boolean(expectedRelease) &&
      roleKeys.releaseBuildKey === templateManifest.buildKey &&
      expectedRelease.dirs.web === `web/${roleKeys.webBuildKey}`,
    { roleKeys, releaseBuildKey: roleKeys.releaseBuildKey, buildKey: templateManifest.buildKey },
  );
  const expectedAnchorName = releaseDirName(buildId, scenario.platform, scenario.arch, templateManifest.buildKey);
  const archiveRoot = cloneTemplate(template, scenario);
  checks.check('F4a archive carries a valid release manifest', existsSync(path.join(archiveRoot, RELEASE_MARKER_FILE)));
  const archiveRelease = parseReleaseManifest(
    JSON.parse(readFileSync(path.join(archiveRoot, RELEASE_MARKER_FILE), 'utf8')),
  );
  checks.check(
    'F4a archive release manifest matches manifest/roleKeys',
    Boolean(archiveRelease) && Boolean(expectedRelease) && releaseManifestsEqual(archiveRelease, expectedRelease),
  );

  const { result: install } = installFromArchive(scenario, archiveRoot, templateManifest, { env: f4aEnv });
  checks.check(
    'F4a install exit 0 and reports the release anchor',
    install.exitCode === 0 &&
      install.json?.ok === true &&
      install.json?.buildId === buildId &&
      install.json?.buildKey === templateManifest.buildKey &&
      install.json?.runtimeDir === `runtime/${expectedAnchorName}`,
    {
      exitCode: install.exitCode,
      code: install.json?.code,
      reason: install.json?.reason,
      runtimeDir: install.json?.runtimeDir,
      stderrTail: install.stderr.trim().slice(-400),
    },
  );
  checks.check(
    'F4a install runtimeDir stays a single-segment anchor',
    String(install.json?.runtimeDir).split('/').length === 2 && String(install.json?.runtimeDir).startsWith('runtime/'),
    { runtimeDir: install.json?.runtimeDir },
  );

  const anchorAbs = path.join(runtimeRoot, expectedAnchorName);
  const anchorMarkerPath = path.join(anchorAbs, '.hermit-runtime.json');
  const anchorReleasePath = path.join(anchorAbs, RELEASE_MARKER_FILE);
  checks.check(
    'F4a anchor exists with legacy layout and release manifest',
    existsSync(path.join(anchorAbs, 'server', 'src', 'index.ts')) &&
      existsSync(path.join(anchorAbs, 'server', 'src', 'roles', 'api-main.ts')) &&
      existsSync(path.join(anchorAbs, 'web', 'dist', 'index.html')) &&
      existsSync(anchorMarkerPath) &&
      existsSync(anchorReleasePath),
    { anchor: expectedAnchorName },
  );
  const anchorMarker = readJson(anchorMarkerPath);
  checks.check(
    'F4a anchor marker keeps the legacy shape without role fields',
    parseRuntimeMarker(anchorMarker) !== null &&
      !('role' in anchorMarker) &&
      anchorMarker.format === 1 &&
      anchorMarker.buildKey === templateManifest.buildKey &&
      anchorMarker.depsKey === templateManifest.depsKey &&
      anchorMarker.buildId === buildId &&
      anchorMarker.platform === scenario.platform &&
      anchorMarker.arch === scenario.arch &&
      anchorMarker.builtAt === templateManifest.builtAt &&
      anchorMarker.launcher === 'node' &&
      anchorMarker.nodeKey === templateManifest.nodeKey &&
      anchorMarker.nodeVersion === templateManifest.nodeVersion,
    { anchorMarker },
  );
  const releaseOnDisk = parseReleaseManifest(JSON.parse(readFileSync(anchorReleasePath, 'utf8')), {
    expectedDirName: expectedAnchorName,
  });
  checks.check(
    'F4a anchor .hermit-release.json is 0600 and matches the role layout',
    Boolean(releaseOnDisk) &&
      Boolean(expectedRelease) &&
      releaseManifestsEqual(releaseOnDisk, expectedRelease) &&
      (scenario.platform === 'win32' || fileMode(anchorReleasePath) === 0o600),
    {
      release: releaseOnDisk,
      mode: fileMode(anchorReleasePath),
      dirs: releaseOnDisk?.dirs,
    },
  );
  checks.check(
    'F4a anchor keeps legacy deps/node references',
    realpathSync(path.join(anchorAbs, 'server', 'node_modules')) ===
      realpathSync(path.join(runtimeRoot, 'deps', templateManifest.depsKey, 'node_modules')) &&
      existsSync(
        path.join(
          runtimeRoot,
          'node',
          templateManifest.nodeKey,
          'bin',
          scenario.platform === 'win32' ? 'node.exe' : 'node',
        ),
      ),
    { depsKey: templateManifest.depsKey, nodeKey: templateManifest.nodeKey },
  );

  const apiRel = releaseOnDisk?.dirs.api;
  const webRel = releaseOnDisk?.dirs.web;
  const expectedRunnerRel = expectedRelease?.dirs.runner ?? null;
  const runnerRel = releaseOnDisk?.dirs.runner ?? null;
  const runnerAbs = runnerRel ? path.join(runtimeRoot, ...runnerRel.split('/')) : null;
  checks.check(
    'F4a release dirs use api/<5-segment>, web/<webBuildKey> and runner role when runner-main exists',
    typeof apiRel === 'string' &&
      apiRel.startsWith('api/') &&
      apiRel.split('/').length === 2 &&
      apiRel.split('/')[1].split('-').length === 5 &&
      webRel === `web/${roleKeys.webBuildKey}` &&
      runnerRel === expectedRunnerRel &&
      (expectedRunnerRel === null
        ? !existsSync(path.join(runtimeRoot, 'runner'))
        : runnerRel !== null &&
          runnerAbs !== null &&
          existsSync(path.join(runnerAbs, 'server', 'src', 'roles', 'runner-main.ts')) &&
          existsSync(path.join(runnerAbs, '.hermit-runtime.json'))),
    { apiRel, webRel, runner: runnerRel, expectedRunner: expectedRunnerRel },
  );
  if (runnerRel !== null && runnerAbs !== null) {
    const runnerMarker = roleMarkerAt(path.join(runnerAbs, '.hermit-runtime.json'), 'runner');
    checks.check(
      'F4a Runner role marker matches release identity',
      runnerMarker !== null &&
        runnerMarker.role === 'runner' &&
        runnerMarker.runnerBuildKey === roleKeys.runnerBuildKey &&
        runnerMarker.releaseBuildKey === templateManifest.buildKey &&
        runnerMarker.buildId === buildId &&
        runnerMarker.appVersion === templateManifest.version &&
        runnerMarker.builtAt === templateManifest.builtAt &&
        runnerMarker.platform === scenario.platform &&
        runnerMarker.arch === scenario.arch &&
        runnerMarker.depsKey === templateManifest.depsKey &&
        runnerMarker.nodeKey === templateManifest.nodeKey,
      { runnerMarker },
    );
  }

  const apiAbs = path.join(runtimeRoot, ...apiRel.split('/'));
  const webAbs = path.join(runtimeRoot, ...webRel.split('/'));
  const apiMarkerPath = path.join(apiAbs, '.hermit-runtime.json');
  const webMarkerPath = path.join(webAbs, '.hermit-runtime.json');
  const roleDepsDir = path.join(runtimeRoot, 'roles', 'deps', templateManifest.depsKey);
  const roleNodeDir = path.join(runtimeRoot, 'roles', 'node', templateManifest.nodeKey);
  const depsMarkerPath = path.join(roleDepsDir, '.hermit-deps.json');
  const nodeMarkerPath = path.join(roleNodeDir, '.hermit-node.json');
  const roleNodeBinary = path.join(roleNodeDir, 'bin', scenario.platform === 'win32' ? 'node.exe' : 'node');

  checks.check(
    'F4a API role has server only, api-main entry, marker and roles/deps link',
    existsSync(path.join(apiAbs, 'server', 'src', 'roles', 'api-main.ts')) &&
      !existsSync(path.join(apiAbs, 'web')) &&
      existsSync(apiMarkerPath) &&
      (scenario.platform === 'win32' || fileMode(apiMarkerPath) === 0o600) &&
      realpathSync(path.join(apiAbs, 'server', 'node_modules')) ===
        realpathSync(path.join(roleDepsDir, 'node_modules')),
    { apiRel, apiMarkerMode: fileMode(apiMarkerPath) },
  );
  const apiMarker = roleMarkerAt(apiMarkerPath, 'api');
  checks.check(
    'F4a API role marker matches release identity',
    apiMarker !== null &&
      apiMarker.role === 'api' &&
      apiMarker.apiBuildKey === roleKeys.apiBuildKey &&
      apiMarker.releaseBuildKey === templateManifest.buildKey &&
      apiMarker.buildId === buildId &&
      apiMarker.appVersion === templateManifest.version &&
      apiMarker.builtAt === templateManifest.builtAt &&
      apiMarker.platform === scenario.platform &&
      apiMarker.arch === scenario.arch &&
      apiMarker.depsKey === templateManifest.depsKey &&
      apiMarker.nodeKey === templateManifest.nodeKey &&
      apiMarker.nodeVersion === templateManifest.nodeVersion,
    { apiMarker },
  );

  checks.check(
    'F4a Web role has root index.html and marker',
    existsSync(path.join(webAbs, 'index.html')) &&
      !existsSync(path.join(webAbs, 'dist')) &&
      existsSync(webMarkerPath) &&
      (scenario.platform === 'win32' || fileMode(webMarkerPath) === 0o600),
    { webRel, webMarkerMode: fileMode(webMarkerPath) },
  );
  const webMarker = roleMarkerAt(webMarkerPath, 'web');
  checks.check(
    'F4a Web role marker matches release identity',
    webMarker !== null &&
      webMarker.role === 'web' &&
      webMarker.webBuildKey === roleKeys.webBuildKey &&
      webMarker.releaseBuildKey === templateManifest.buildKey &&
      webMarker.buildId === buildId &&
      webMarker.appVersion === templateManifest.version &&
      webMarker.builtAt === templateManifest.builtAt &&
      webMarker.platform === scenario.platform &&
      webMarker.arch === scenario.arch,
    { webMarker },
  );

  checks.check(
    'F4a roles namespace has independent deps and node dirs with markers',
    existsSync(path.join(roleDepsDir, 'node_modules')) &&
      existsSync(depsMarkerPath) &&
      readJson(depsMarkerPath).format === 1 &&
      readJson(depsMarkerPath).depsKey === templateManifest.depsKey &&
      existsSync(roleNodeBinary) &&
      existsSync(nodeMarkerPath) &&
      !lstatSync(roleDepsDir).isSymbolicLink() &&
      !lstatSync(roleNodeDir).isSymbolicLink() &&
      !existsSync(path.join(runtimeRoot, 'roles', 'deps', 'current')) &&
      !existsSync(path.join(runtimeRoot, 'roles', 'node', 'current')),
    { depsKey: templateManifest.depsKey, nodeKey: templateManifest.nodeKey },
  );
  const roleNodeMarker = readJson(nodeMarkerPath);
  checks.check(
    'F4a roles node marker matches node identity',
    roleNodeMarker.format === 1 &&
      roleNodeMarker.nodeKey === templateManifest.nodeKey &&
      roleNodeMarker.nodeVersion === templateManifest.nodeVersion &&
      roleNodeMarker.platform === scenario.platform &&
      roleNodeMarker.arch === scenario.arch,
    { roleNodeMarker },
  );
  const roleNodeVersion = spawnSync(roleNodeBinary, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  checks.check(
    'F4a roles node binary reports the expected version',
    roleNodeVersion.status === 0 && roleNodeVersion.stdout.trim() === `v${templateManifest.nodeVersion}`,
    { output: roleNodeVersion.stdout.trim() },
  );
  const legacyNodeBinary = path.join(
    runtimeRoot,
    'node',
    templateManifest.nodeKey,
    'bin',
    scenario.platform === 'win32' ? 'node.exe' : 'node',
  );
  checks.check(
    'F4a legacy runtime node/deps stay separate from roles namespace',
    realpathSync(path.join(roleDepsDir, 'node_modules')) !==
      realpathSync(path.join(runtimeRoot, 'deps', templateManifest.depsKey, 'node_modules')) &&
      realpathSync(path.join(roleNodeDir, 'bin', scenario.platform === 'win32' ? 'node.exe' : 'node')) !==
        realpathSync(legacyNodeBinary),
  );

  checks.check(
    'F4a stable links point at the anchor and legacy node only',
    pathLinkTarget(scenario.home, 'runtime/current') === expectedAnchorName &&
      pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
    {
      current: pathLinkTarget(scenario.home, 'runtime/current'),
      nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    },
  );

  const readUpgradeState = () => readJson(path.join(runtimeRoot, 'upgrade.json'));
  const state1 = readUpgradeState();
  const active1Keys = Object.keys(state1.active ?? {}).sort();
  checks.check(
    'F4a upgrade.json active is the single anchor with release buildKey and known fields only',
    state1.pending === null &&
      state1.active?.runtimeDir === `runtime/${expectedAnchorName}` &&
      state1.active?.buildKey === roleKeys.releaseBuildKey &&
      state1.active?.buildKey === templateManifest.buildKey &&
      state1.active?.buildId === buildId &&
      state1.active?.appVersion === templateManifest.version &&
      state1.active?.builtAt === templateManifest.builtAt &&
      state1.active?.depsKey === templateManifest.depsKey &&
      state1.active?.platform === scenario.platform &&
      state1.active?.arch === scenario.arch &&
      JSON.stringify(active1Keys) ===
        JSON.stringify([
          'appVersion',
          'arch',
          'buildId',
          'buildKey',
          'builtAt',
          'depsKey',
          'observedAt',
          'platform',
          'runtimeDir',
        ]),
    { activeKeys: active1Keys, active: state1.active },
  );

  // Repeat install reuses every published directory and rewrites only the legacy anchor marker mtime.
  const past = new Date('2025-04-04T00:00:00.000Z');
  const markerPaths = [
    anchorReleasePath,
    apiMarkerPath,
    webMarkerPath,
    depsMarkerPath,
    nodeMarkerPath,
    anchorMarkerPath,
  ];
  const preservedBefore = new Map(
    markerPaths.map((file) => {
      utimesSync(file, past, past);
      return [file, { raw: readFileSync(file, 'utf8'), ino: statSync(file).ino }];
    }),
  );
  const repeat = installFromArchive(scenario, archiveRoot, templateManifest, { env: f4aEnv });
  checks.check(
    'F4a repeat install succeeds as reused',
    repeat.result.exitCode === 0 && repeat.result.json?.ok === true && repeat.result.json?.reused === true,
    { exitCode: repeat.result.exitCode, reused: repeat.result.json?.reused },
  );
  for (const file of markerPaths.slice(0, 5)) {
    const before = preservedBefore.get(file);
    checks.check(
      `F4a repeat install does not rewrite ${path.basename(path.dirname(file))}/${path.basename(file)}`,
      readFileSync(file, 'utf8') === before?.raw &&
        statSync(file).ino === before?.ino &&
        statSync(file).mtimeMs === past.getTime(),
      { ino: statSync(file).ino, mtimeMs: statSync(file).mtimeMs },
    );
  }
  checks.check(
    'F4a repeat install keeps anchor legacy marker content and refreshes mtime only',
    readFileSync(anchorMarkerPath, 'utf8') === preservedBefore.get(anchorMarkerPath)?.raw &&
      statSync(anchorMarkerPath).ino === preservedBefore.get(anchorMarkerPath)?.ino &&
      statSync(anchorMarkerPath).mtimeMs > past.getTime(),
    { mtimeMs: statSync(anchorMarkerPath).mtimeMs },
  );
  checks.check('F4a install leaves no temp dirs', runtimeTempEntries(runtimeRoot).length === 0, {
    temps: runtimeTempEntries(runtimeRoot),
  });
  rmSync(archiveRoot, { recursive: true, force: true });

  // Existing startup path (P2a path b fallback to the anchor) must start and stop the F4a layout.
  const start1 = runF4a(['start', '--json'], { timeout: 120_000 });
  checks.check(
    'F4a start exit 0 via existing path',
    start1.exitCode === 0 && start1.json?.ok === true && start1.json?.mode === 'spawned',
    { exitCode: start1.exitCode, mode: start1.json?.mode, stderrTail: start1.stderr.trim().slice(-400) },
  );
  const pid1 = start1.json.pid;
  checks.check('F4a start pid alive', Number.isInteger(pid1) && isAlive(pid1), { pid: pid1 });
  scenario.trackedPids.add(pid1);
  await scenario.waitRunning(pid1);
  const health1Ready = await waitFor(
    async () => {
      const current = await scenario.health();
      return current.api?.available === true && Number.isInteger(current.api?.pid) ? current : false;
    },
    30_000,
    'F4a API ready',
  );
  checks.check(
    'F4a start health keeps the anchor release identity and starts API',
    health1Ready.ok === true &&
      health1Ready.pid === pid1 &&
      health1Ready.buildId === buildId &&
      health1Ready.runtimeBuildKey === templateManifest.buildKey &&
      health1Ready.runtimeLauncher === 'node' &&
      health1Ready.api?.available === true,
    {
      pid: health1Ready.pid,
      buildId: health1Ready.buildId,
      runtimeBuildKey: health1Ready.runtimeBuildKey,
      api: health1Ready.api,
    },
  );
  const supervisorKey = roleKeys.supervisorBuildKey;
  const apiKey = roleKeys.apiBuildKey;
  const releaseKey = roleKeys.releaseBuildKey;
  const apiPid1 = health1Ready.api?.pid;
  const apiBootId1 = health1Ready.api?.bootId;
  checks.check(
    'F4a health exposes release identity, supervisorBuildKey and apiBuildKey',
    health1Ready.ok === true &&
      health1Ready.pid === pid1 &&
      health1Ready.version === templateManifest.version &&
      health1Ready.buildId === buildId &&
      health1Ready.runtimeBuildKey === releaseKey &&
      health1Ready.runtimeBuiltAt === templateManifest.builtAt &&
      health1Ready.runtimePlatform === scenario.platform &&
      health1Ready.runtimeArch === scenario.arch &&
      health1Ready.runtimeLauncher === 'node' &&
      health1Ready.supervisor?.pid === pid1 &&
      health1Ready.supervisor?.buildKey === supervisorKey &&
      health1Ready.api?.available === true &&
      health1Ready.api?.buildKey === apiKey &&
      Array.isArray(health1Ready.runners) &&
      health1Ready.runners.length === 0,
    {
      health: {
        version: health1Ready.version,
        buildId: health1Ready.buildId,
        runtimeBuildKey: health1Ready.runtimeBuildKey,
        runtimeBuiltAt: health1Ready.runtimeBuiltAt,
        runtimePlatform: health1Ready.runtimePlatform,
        runtimeArch: health1Ready.runtimeArch,
        runtimeLauncher: health1Ready.runtimeLauncher,
        supervisor: health1Ready.supervisor,
        api: health1Ready.api,
        runners: health1Ready.runners,
      },
      roleKeys,
    },
  );
  const f4aInstance = readJson(path.join(scenario.home, 'server.json'));
  checks.check(
    'F4a server.json carries the same release/supervisor/api identities',
    f4aInstance.app === 'hermit' &&
      f4aInstance.pid === pid1 &&
      f4aInstance.port === scenario.port &&
      f4aInstance.version === templateManifest.version &&
      f4aInstance.buildId === buildId &&
      f4aInstance.runtimeBuildKey === releaseKey &&
      f4aInstance.runtimeBuiltAt === templateManifest.builtAt &&
      f4aInstance.runtimePlatform === scenario.platform &&
      f4aInstance.runtimeArch === scenario.arch &&
      f4aInstance.runtimeLauncher === 'node' &&
      f4aInstance.bootId === health1Ready.bootId &&
      f4aInstance.supervisor?.pid === pid1 &&
      f4aInstance.supervisor?.bootId === health1Ready.bootId &&
      f4aInstance.supervisor?.buildKey === supervisorKey &&
      f4aInstance.api?.pid === apiPid1 &&
      f4aInstance.api?.bootId === apiBootId1 &&
      f4aInstance.api?.buildKey === apiKey,
    {
      pid: f4aInstance.pid,
      runtimeBuildKey: f4aInstance.runtimeBuildKey,
      supervisor: f4aInstance.supervisor,
      api: f4aInstance.api,
    },
  );
  const f4aState1 = readJson(path.join(runtimeRoot, 'supervisor.json'));
  checks.check(
    'F4a supervisor.json activeRelease adopts the manifest role dirs and null rollbackTarget',
    f4aState1.supervisorBuildKey === supervisorKey &&
      f4aState1.activeRelease?.releaseAnchor === realpathSync(anchorAbs) &&
      f4aState1.activeRelease?.releaseBuildKey === releaseKey &&
      f4aState1.activeRelease?.buildId === buildId &&
      f4aState1.activeRelease?.version === templateManifest.version &&
      f4aState1.activeRelease?.apiDir === realpathSync(apiAbs) &&
      f4aState1.activeRelease?.webDir === realpathSync(webAbs) &&
      f4aState1.activeRelease?.runtimeBuildKey === releaseKey &&
      f4aState1.activeRelease?.runtimeBuiltAt === templateManifest.builtAt &&
      f4aState1.api?.buildKey === apiKey &&
      f4aState1.api?.rollbackTarget === null,
    {
      supervisorBuildKey: f4aState1.supervisorBuildKey,
      activeRelease: f4aState1.activeRelease,
      api: f4aState1.api,
    },
  );
  const f4aSupervisorCommand = processCommand(pid1);
  const f4aApiCommand = processCommand(apiPid1);
  const f4aSupervisorCommandNorm = f4aSupervisorCommand.replaceAll('\\', '/');
  const f4aApiCommandNorm = f4aApiCommand.replaceAll('\\', '/');
  const f4aExpectedNode = `runtime/node/${templateManifest.nodeKey}/bin/${scenario.platform === 'win32' ? 'node.exe' : 'node'} --import tsx`;
  checks.check(
    'F4a Supervisor starts from the anchor and API from runtime/api/<dir> roles/api-main.ts',
    f4aSupervisorCommandNorm.includes(f4aExpectedNode) &&
      f4aSupervisorCommandNorm.includes(`/runtime/${expectedAnchorName}/server/src/index.ts`) &&
      f4aSupervisorCommandNorm.includes('--role=supervisor') &&
      f4aApiCommandNorm.includes(f4aExpectedNode) &&
      f4aApiCommandNorm.includes(`/runtime/${apiRel}/server/src/roles/api-main.ts`) &&
      f4aApiCommandNorm.includes('--role=api') &&
      !f4aApiCommandNorm.includes(`/runtime/${expectedAnchorName}/server/src/roles/api-main.ts`),
    {
      supervisorTail: f4aSupervisorCommand.slice(-260),
      apiTail: f4aApiCommand.slice(-260),
    },
  );
  checks.check(
    'F4a without rollbackTarget creates no gc.lock',
    !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')),
  );
  const f4aLog1 = path.join(scenario.home, 'logs', `supervisor-${health1Ready.bootId}.jsonl`);
  await waitFor(
    () => existsSync(f4aLog1) && parseJsonlFile(f4aLog1).some((line) => line.msg === 'supervisor_started'),
    10_000,
    'F4a supervisor_started log',
  );
  const f4aStarted = parseJsonlFile(f4aLog1).find((line) => line.msg === 'supervisor_started');
  checks.check(
    'F4a supervisor_started logs b_release and the three role keys without paths',
    f4aStarted?.data?.activeReleasePath === 'b_release' &&
      f4aStarted?.data?.buildKey === supervisorKey &&
      f4aStarted?.data?.supervisorBuildKey === supervisorKey &&
      f4aStarted?.data?.releaseBuildKey === releaseKey &&
      f4aStarted?.data?.apiBuildKey === apiKey &&
      f4aStarted?.data?.runtimeBuildKey === releaseKey &&
      [f4aStarted?.data?.supervisorBuildKey, f4aStarted?.data?.releaseBuildKey, f4aStarted?.data?.apiBuildKey].every(
        (value) => typeof value === 'string' && !value.includes('/') && !value.includes(scenario.home),
      ),
    { started: f4aStarted?.data },
  );

  const stop1 = runF4a(['stop', '--json']);
  checks.check(
    'F4a stop exit 0 API',
    stop1.exitCode === 0 && stop1.json?.stopped === true && stop1.json?.method === 'api',
    { exitCode: stop1.exitCode, method: stop1.json?.method, code: stop1.json?.code, reason: stop1.json?.reason },
  );
  await scenario.waitExit(pid1);
  if (Number.isInteger(health1Ready.api?.pid)) {
    await waitFor(() => !isAlive(health1Ready.api.pid), 15_000, 'F4a API exit');
  }
  await waitFor(
    () =>
      existsSync(f4aLog1) &&
      parseJsonlFile(f4aLog1).some((line) => line.msg === 'supervisor_stopped') &&
      parseJsonlFile(path.join(scenario.home, 'logs', `api-${apiBootId1}.jsonl`)).some(
        (line) => line.msg === 'server_stopped',
      ),
    10_000,
    'F4a stop logs',
  );
  const f4aStopLines = parseJsonlFile(f4aLog1);
  const f4aRequestedIndex = f4aStopLines.findIndex((line) => line.msg === 'server_stop_requested');
  const f4aApiExitedIndex = f4aStopLines.findIndex((line) => line.msg === 'api_exited');
  const f4aStoppedIndex = f4aStopLines.findIndex((line) => line.msg === 'supervisor_stopped');
  const f4aStopped = f4aStopLines.find((line) => line.msg === 'supervisor_stopped');
  checks.check(
    'F4a stop orders stop_requested -> api_exited -> supervisor_stopped and logs identity keys',
    f4aRequestedIndex >= 0 &&
      f4aApiExitedIndex > f4aRequestedIndex &&
      f4aStoppedIndex > f4aApiExitedIndex &&
      f4aStopped?.data?.supervisorBuildKey === supervisorKey &&
      f4aStopped?.data?.releaseBuildKey === releaseKey &&
      f4aStopped?.data?.apiBuildKey === apiKey,
    { requestedIndex: f4aRequestedIndex, apiExitedIndex: f4aApiExitedIndex, stoppedIndex: f4aStoppedIndex },
  );
  checks.check(
    'F4a stop removes server.json and leaves no gc.lock',
    !existsSync(path.join(scenario.home, 'server.json')) && !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')),
  );

  // Upgrade to an ad-hoc next version: new anchor/apiDir, shared web dir, untouched old release.
  for (const file of [
    anchorMarkerPath,
    anchorReleasePath,
    apiMarkerPath,
    webMarkerPath,
    depsMarkerPath,
    nodeMarkerPath,
  ]) {
    utimesSync(file, past, past);
  }
  const untouchedPaths = [
    anchorMarkerPath,
    anchorReleasePath,
    apiMarkerPath,
    webMarkerPath,
    depsMarkerPath,
    nodeMarkerPath,
  ];
  const untouchedBefore = new Map(
    untouchedPaths.map((file) => [
      file,
      { raw: readFileSync(file, 'utf8'), ino: statSync(file).ino, mtimeMs: statSync(file).mtimeMs },
    ]),
  );
  const k2Root = path.join(scenario.dir, '归档 目录', 'K2 F4a 角色');
  cloneDir(template, k2Root);
  const v2 = bumpPatch(templateManifest.version, 1);
  const builtAt2 = new Date(Date.now() + 60_000).toISOString();
  const manifest2 = makeAdHocVersion(k2Root, { version: v2, builtAt: builtAt2 });
  const release2 = createReleaseManifest({
    buildId: `desktop@${v2}`,
    appVersion: v2,
    builtAt: builtAt2,
    platform: scenario.platform,
    arch: scenario.arch,
    roleKeys: manifest2.roleKeys,
    depsKey: manifest2.depsKey,
    nodeKey: manifest2.nodeKey,
    runnerPresent: existsSync(path.join(k2Root, 'server', 'src', 'roles', 'runner-main.ts')),
  });
  checks.check(
    'F4a ad-hoc next release shares the web dir and gets a new apiDir',
    Boolean(release2) &&
      release2.dirs.web === releaseOnDisk?.dirs.web &&
      release2.dirs.api !== releaseOnDisk?.dirs.api &&
      release2.dirs.api !== null,
    { web: release2?.dirs.web, api: release2?.dirs.api, oldApi: releaseOnDisk?.dirs.api },
  );
  const anchor2Name = releaseDirName(`desktop@${v2}`, scenario.platform, scenario.arch, manifest2.buildKey);
  const upgrade2 = runF4a(['upgrade', k2Root, '--json'], { timeout: 180_000 });
  checks.check(
    'F4a offline upgrade exits 0 with outcome upgraded',
    upgrade2.exitCode === 0 &&
      upgrade2.json?.ok === true &&
      upgrade2.json?.outcome === 'upgraded' &&
      upgrade2.json?.buildId === `desktop@${v2}` &&
      upgrade2.json?.buildKey === manifest2.buildKey &&
      upgrade2.json?.runtimeDir === `runtime/${anchor2Name}`,
    {
      exitCode: upgrade2.exitCode,
      outcome: upgrade2.json?.outcome,
      buildId: upgrade2.json?.buildId,
      buildKey: upgrade2.json?.buildKey,
      runtimeDir: upgrade2.json?.runtimeDir,
      code: upgrade2.json?.code,
      reason: upgrade2.json?.reason,
      stderrTail: upgrade2.stderr.trim().slice(-400),
    },
  );
  const pid2 = upgrade2.json.pid;
  checks.check('F4a upgrade pid alive', Number.isInteger(pid2) && isAlive(pid2), { pid: pid2 });
  scenario.trackedPids.add(pid2);
  await scenario.waitRunning(pid2);
  const health2Ready = await waitFor(
    async () => {
      const current = await scenario.health();
      return current.pid === pid2 && current.api?.available === true && Number.isInteger(current.api?.pid)
        ? current
        : false;
    },
    30_000,
    'F4a upgraded API ready',
  );
  checks.check(
    'F4a upgraded health reports the new anchor release identity',
    health2Ready.ok === true &&
      health2Ready.pid === pid2 &&
      health2Ready.buildId === `desktop@${v2}` &&
      health2Ready.runtimeBuildKey === manifest2.buildKey &&
      health2Ready.runtimeLauncher === 'node' &&
      health2Ready.api?.available === true,
    {
      pid: health2Ready.pid,
      buildId: health2Ready.buildId,
      runtimeBuildKey: health2Ready.runtimeBuildKey,
    },
  );
  const api2Rel = release2.dirs.api;
  const api2DirAbs = path.join(runtimeRoot, ...api2Rel.split('/'));
  const anchor2DirAbs = path.join(runtimeRoot, anchor2Name);
  checks.check(
    'F4a upgraded health/server.json use the new release role keys',
    health2Ready.version === v2 &&
      health2Ready.buildId === `desktop@${v2}` &&
      health2Ready.runtimeBuildKey === manifest2.roleKeys.releaseBuildKey &&
      health2Ready.runtimeBuiltAt === builtAt2 &&
      health2Ready.runtimePlatform === scenario.platform &&
      health2Ready.runtimeArch === scenario.arch &&
      health2Ready.runtimeLauncher === 'node' &&
      health2Ready.supervisor?.pid === pid2 &&
      health2Ready.supervisor?.buildKey === manifest2.roleKeys.supervisorBuildKey &&
      health2Ready.api?.buildKey === manifest2.roleKeys.apiBuildKey &&
      Array.isArray(health2Ready.runners) &&
      health2Ready.runners.length === 0,
    {
      version: health2Ready.version,
      buildId: health2Ready.buildId,
      runtimeBuildKey: health2Ready.runtimeBuildKey,
      supervisor: health2Ready.supervisor,
      api: health2Ready.api,
    },
  );
  const f4aInstance2 = readJson(path.join(scenario.home, 'server.json'));
  const f4aState2 = readJson(path.join(runtimeRoot, 'supervisor.json'));
  checks.check(
    'F4a upgraded server.json and supervisor state match the upgraded role layout',
    f4aInstance2.pid === pid2 &&
      f4aInstance2.buildId === `desktop@${v2}` &&
      f4aInstance2.runtimeBuildKey === manifest2.roleKeys.releaseBuildKey &&
      f4aInstance2.runtimeBuiltAt === builtAt2 &&
      f4aInstance2.supervisor?.buildKey === manifest2.roleKeys.supervisorBuildKey &&
      f4aInstance2.api?.buildKey === manifest2.roleKeys.apiBuildKey &&
      f4aState2.supervisorBuildKey === manifest2.roleKeys.supervisorBuildKey &&
      f4aState2.activeRelease?.releaseAnchor === realpathSync(anchor2DirAbs) &&
      f4aState2.activeRelease?.apiDir === realpathSync(api2DirAbs) &&
      f4aState2.activeRelease?.webDir === realpathSync(webAbs) &&
      f4aState2.activeRelease?.releaseBuildKey === manifest2.roleKeys.releaseBuildKey &&
      f4aState2.api?.buildKey === manifest2.roleKeys.apiBuildKey &&
      f4aState2.api?.rollbackTarget === null,
    {
      serverJson: {
        pid: f4aInstance2.pid,
        buildId: f4aInstance2.buildId,
        runtimeBuildKey: f4aInstance2.runtimeBuildKey,
        supervisor: f4aInstance2.supervisor,
        api: f4aInstance2.api,
      },
      supervisorState: f4aState2,
    },
  );
  const f4aApiCommand2 = processCommand(health2Ready.api.pid);
  const f4aSupervisorCommand2Norm = processCommand(pid2).replaceAll('\\', '/');
  const f4aApiCommand2Norm = f4aApiCommand2.replaceAll('\\', '/');
  checks.check(
    'F4a upgraded API starts from the new runtime/api/<dir> and Supervisor from the new anchor',
    f4aSupervisorCommand2Norm.includes(`/runtime/${anchor2Name}/server/src/index.ts`) &&
      f4aApiCommand2Norm.includes(`/runtime/${api2Rel}/server/src/roles/api-main.ts`) &&
      f4aApiCommand2Norm.includes('--role=api') &&
      !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')),
    {
      supervisorTail: processCommand(pid2).slice(-260),
      apiTail: f4aApiCommand2.slice(-260),
    },
  );
  const stop2 = runF4a(['stop', '--json']);
  checks.check(
    'F4a upgraded stop exit 0 API',
    stop2.exitCode === 0 && stop2.json?.stopped === true && stop2.json?.method === 'api',
    { exitCode: stop2.exitCode, method: stop2.json?.method, code: stop2.json?.code, reason: stop2.json?.reason },
  );
  await scenario.waitExit(pid2);
  if (Number.isInteger(health2Ready.api?.pid)) {
    await waitFor(() => !isAlive(health2Ready.api.pid), 15_000, 'F4a upgraded API exit');
  }
  checks.check(
    'F4a upgraded stop removes server.json and leaves no gc.lock',
    !existsSync(path.join(scenario.home, 'server.json')) && !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')),
  );
  // F4a-on GC in the installed release: dry-run plans only the superseded
  // release1 anchor/api, real cleanup deletes them and keeps release2/web/
  // shared role deps+node intact.
  const f4aGcEnv = {
    ...f4aEnv,
    HERMIT_RUNTIME_GC_GRACE_MS: '0',
  };
  const api2CleanupAbs = path.join(runtimeRoot, ...release2.dirs.api.split('/'));
  const cleanupBefore = snapshotRuntimeShallow(scenario.home);
  const f4aCleanupDry = runF4a(['cleanup', '--dry-run', '--json'], { env: f4aGcEnv });
  const f4aCleanupDryPlan = f4aCleanupDry.json?.plan ?? {};
  const cleanupAfterDry = snapshotRuntimeShallow(scenario.home);
  checks.check(
    'F4a cleanup dry-run plans release1 anchor/api removal and protects release2/web/role deps+node without writing',
    f4aCleanupDry.exitCode === 0 &&
      f4aCleanupDry.json?.ok === true &&
      f4aCleanupDry.json?.dryRun === true &&
      f4aCleanupDry.json?.roleLayout === true &&
      f4aCleanupDry.json?.counts?.removedBuilds === 0 &&
      f4aCleanupDryPlan.builds?.includes(expectedAnchorName) &&
      !f4aCleanupDryPlan.builds?.includes(anchor2Name) &&
      f4aCleanupDryPlan.roles?.api?.includes(apiRel) &&
      !f4aCleanupDryPlan.roles?.api?.includes(release2.dirs.api) &&
      !f4aCleanupDryPlan.roles?.web?.includes(webRel) &&
      !f4aCleanupDryPlan.roles?.deps?.includes(templateManifest.depsKey) &&
      !f4aCleanupDryPlan.roles?.node?.includes(templateManifest.nodeKey) &&
      !f4aCleanupDryPlan.deps?.includes(templateManifest.depsKey) &&
      !f4aCleanupDryPlan.nodes?.includes(templateManifest.nodeKey) &&
      existsSync(anchorAbs) &&
      existsSync(apiAbs) &&
      JSON.stringify(cleanupBefore) === JSON.stringify(cleanupAfterDry),
    {
      exitCode: f4aCleanupDry.exitCode,
      code: f4aCleanupDry.json?.code,
      reason: f4aCleanupDry.json?.reason,
      plan: f4aCleanupDryPlan,
      graceMs: f4aCleanupDry.json?.graceMs,
      skippedReasons: f4aCleanupDry.json?.skippedReasons,
      entries: f4aCleanupDry.json?.entries,
      stderrTail: f4aCleanupDry.stderr.trim().slice(-400),
    },
  );
  const f4aCleanupReal = runF4a(['cleanup', '--json'], { env: f4aGcEnv });
  const f4aCleanupRealJson = f4aCleanupReal.json;
  checks.check(
    'F4a real cleanup removes release1 anchor/api only and keeps release2/web/role deps+node',
    f4aCleanupReal.exitCode === 0 &&
      f4aCleanupRealJson?.ok === true &&
      f4aCleanupRealJson?.dryRun === false &&
      f4aCleanupRealJson?.roleLayout === true &&
      f4aCleanupRealJson?.counts?.removedBuilds === 1 &&
      f4aCleanupRealJson?.counts?.roles?.removed?.api === 1 &&
      f4aCleanupRealJson?.counts?.roles?.removed?.web === 0 &&
      f4aCleanupRealJson?.counts?.roles?.removed?.deps === 0 &&
      f4aCleanupRealJson?.counts?.roles?.removed?.node === 0 &&
      !existsSync(anchorAbs) &&
      !existsSync(apiAbs) &&
      existsSync(anchor2DirAbs) &&
      existsSync(path.join(anchor2DirAbs, RELEASE_MARKER_FILE)) &&
      existsSync(api2CleanupAbs) &&
      existsSync(webAbs) &&
      existsSync(path.join(webAbs, 'index.html')) &&
      existsSync(roleDepsDir) &&
      existsSync(path.join(roleDepsDir, 'node_modules')) &&
      existsSync(depsMarkerPath) &&
      existsSync(roleNodeDir) &&
      existsSync(roleNodeBinary) &&
      existsSync(nodeMarkerPath) &&
      existsSync(path.join(runtimeRoot, 'deps', templateManifest.depsKey)) &&
      existsSync(path.join(runtimeRoot, 'node', templateManifest.nodeKey)) &&
      !existsSync(path.join(runtimeRoot, '.locks', 'gc.lock')) &&
      !existsSync(path.join(runtimeRoot, '.locks', 'ops.lock')) &&
      runtimeTempEntries(runtimeRoot).length === 0,
    {
      exitCode: f4aCleanupReal.exitCode,
      code: f4aCleanupRealJson?.code,
      reason: f4aCleanupRealJson?.reason,
      counts: f4aCleanupRealJson?.counts,
      stderrTail: f4aCleanupReal.stderr.trim().slice(-400),
      remaining: {
        anchor1: existsSync(anchorAbs),
        api1: existsSync(apiAbs),
        anchor2: existsSync(anchor2DirAbs),
        api2: existsSync(api2CleanupAbs),
        web: existsSync(webAbs),
        roleDeps: existsSync(roleDepsDir),
        roleNode: existsSync(roleNodeDir),
        legacyDeps: existsSync(path.join(runtimeRoot, 'deps', templateManifest.depsKey)),
        legacyNode: existsSync(path.join(runtimeRoot, 'node', templateManifest.nodeKey)),
      },
    },
  );
  checks.check(
    'F4a cleanup leaves shared web/role deps/node marker files untouched',
    [webMarkerPath, depsMarkerPath, nodeMarkerPath].every((file) => {
      const before = untouchedBefore.get(file);
      return (
        before !== undefined &&
        readFileSync(file, 'utf8') === before.raw &&
        statSync(file).ino === before.ino &&
        statSync(file).mtimeMs === before.mtimeMs
      );
    }),
    {
      webMarker: roleMarkerAt(webMarkerPath, 'web')?.buildId,
    },
  );

  const anchor2Abs = path.join(runtimeRoot, anchor2Name);
  const anchor2MarkerPath = path.join(anchor2Abs, '.hermit-runtime.json');
  const anchor2ReleasePath = path.join(anchor2Abs, RELEASE_MARKER_FILE);
  checks.check(
    'F4a upgrade publishes the next anchor legacy layout and release manifest',
    existsSync(path.join(anchor2Abs, 'server', 'src', 'index.ts')) &&
      existsSync(path.join(anchor2Abs, 'web', 'dist', 'index.html')) &&
      existsSync(anchor2MarkerPath) &&
      existsSync(anchor2ReleasePath),
  );
  const anchor2Marker = readJson(anchor2MarkerPath);
  checks.check(
    'F4a upgraded anchor marker matches the new release identity',
    parseRuntimeMarker(anchor2Marker) !== null &&
      !('role' in anchor2Marker) &&
      anchor2Marker.buildKey === manifest2.buildKey &&
      anchor2Marker.buildId === `desktop@${v2}` &&
      anchor2Marker.builtAt === builtAt2 &&
      anchor2Marker.depsKey === manifest2.depsKey,
    { anchor2Marker },
  );
  const release2OnDisk = parseReleaseManifest(JSON.parse(readFileSync(anchor2ReleasePath, 'utf8')), {
    expectedDirName: anchor2Name,
  });
  checks.check(
    'F4a upgraded release manifest matches the ad-hoc release and is 0600',
    Boolean(release2OnDisk) &&
      Boolean(release2) &&
      releaseManifestsEqual(release2OnDisk, release2) &&
      (scenario.platform === 'win32' || fileMode(anchor2ReleasePath) === 0o600),
    { release: release2OnDisk, mode: fileMode(anchor2ReleasePath) },
  );
  const api2Abs = path.join(runtimeRoot, ...release2.dirs.api.split('/'));
  const api2Marker = roleMarkerAt(path.join(api2Abs, '.hermit-runtime.json'), 'api');
  checks.check(
    'F4a upgraded API role directory and marker match the new release',
    existsSync(path.join(api2Abs, 'server', 'src', 'roles', 'api-main.ts')) &&
      !existsSync(path.join(api2Abs, 'web')) &&
      api2Marker?.apiBuildKey === manifest2.roleKeys.apiBuildKey &&
      api2Marker.releaseBuildKey === manifest2.buildKey &&
      api2Marker.buildId === `desktop@${v2}` &&
      api2Marker.appVersion === v2 &&
      api2Marker.builtAt === builtAt2 &&
      api2Marker.depsKey === manifest2.depsKey &&
      api2Marker.nodeKey === manifest2.nodeKey,
    { api: release2.dirs.api, marker: api2Marker },
  );

  for (const file of untouchedPaths) {
    if (file === anchorMarkerPath || file === anchorReleasePath || file === apiMarkerPath) {
      continue;
    }
    const before = untouchedBefore.get(file);
    checks.check(
      `F4a upgrade leaves ${path.basename(path.dirname(file))}/${path.basename(file)} untouched`,
      readFileSync(file, 'utf8') === before?.raw &&
        statSync(file).ino === before?.ino &&
        statSync(file).mtimeMs === before?.mtimeMs,
      { ino: statSync(file).ino, mtimeMs: statSync(file).mtimeMs },
    );
  }
  checks.check(
    'F4a upgrade keeps the shared web dir marker provenance on the first release',
    roleMarkerAt(webMarkerPath, 'web')?.buildId === buildId,
    { webMarker: roleMarkerAt(webMarkerPath, 'web') },
  );

  const state2 = readUpgradeState();
  const active2Keys = Object.keys(state2.active ?? {}).sort();
  checks.check(
    'F4a upgraded upgrade.json active points at the next single anchor',
    state2.pending === null &&
      state2.active?.runtimeDir === `runtime/${anchor2Name}` &&
      state2.active?.buildKey === manifest2.buildKey &&
      state2.active?.buildId === `desktop@${v2}` &&
      state2.active?.appVersion === v2 &&
      state2.active?.builtAt === builtAt2 &&
      state2.active?.depsKey === manifest2.depsKey &&
      state2.active?.platform === scenario.platform &&
      state2.active?.arch === scenario.arch &&
      state2.active?.pid === pid2 &&
      typeof state2.active?.bootId === 'string' &&
      state2.active.bootId.length > 0 &&
      JSON.stringify(active2Keys) ===
        JSON.stringify([
          'appVersion',
          'arch',
          'bootId',
          'buildId',
          'buildKey',
          'builtAt',
          'depsKey',
          'observedAt',
          'pid',
          'platform',
          'runtimeDir',
        ]),
    { activeKeys: active2Keys, active: state2.active },
  );
  checks.check(
    'F4a upgraded current link follows the next anchor and node link stays',
    pathLinkTarget(scenario.home, 'runtime/current') === anchor2Name &&
      pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')) === templateManifest.nodeKey,
    {
      current: pathLinkTarget(scenario.home, 'runtime/current'),
      nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    },
  );
  checks.check(
    'F4a upgraded roles deps/node stay shared with the first release',
    existsSync(path.join(roleDepsDir, 'node_modules')) &&
      existsSync(roleNodeBinary) &&
      existsSync(depsMarkerPath) &&
      existsSync(nodeMarkerPath),
  );
  const finalStatus = runF4a(['status', '--json']);
  checks.check(
    'F4a status validates the installed role layout after upgrade',
    finalStatus.exitCode === 1 &&
      finalStatus.json?.running === false &&
      finalStatus.json?.installed?.buildId === `desktop@${v2}` &&
      finalStatus.json?.installed?.buildKey === manifest2.buildKey,
    {
      exitCode: finalStatus.exitCode,
      installed: finalStatus.json?.installed,
      code: finalStatus.json?.code,
      reason: finalStatus.json?.reason,
    },
  );
  checks.check('F4a upgrade leaves no temp dirs', runtimeTempEntries(runtimeRoot).length === 0, {
    temps: runtimeTempEntries(runtimeRoot),
  });
  rmSync(k2Root, { recursive: true, force: true });
  await scenario.snapshotLogs(evidenceDir, 'scenario8-logs');

  return {
    mode: 'f4a-on',
    install: scenario.record(install),
    repeatInstall: scenario.record(repeat.result),
    start: scenario.record(start1),
    health: sanitizeValue(health1Ready, scenario.secrets, scenario.replacements),
    stop: scenario.record(stop1),
    upgrade: scenario.record(upgrade2),
    upgradedHealth: sanitizeValue(health2Ready, scenario.secrets, scenario.replacements),
    upgradedStop: scenario.record(stop2),
    finalStatus: scenario.record(finalStatus),
    anchor: {
      name: expectedAnchorName,
      marker: anchorMarker,
      release: releaseOnDisk,
    },
    upgradedAnchor: {
      name: anchor2Name,
      marker: anchor2Marker,
      release: release2OnDisk,
    },
    roleDirs: {
      api: apiRel,
      web: webRel,
      runner: runnerRel,
      apiMarker,
      webMarker,
      upgradedApi: release2.dirs.api,
      upgradedWeb: release2.dirs.web,
      sharedWebMarkerProvenanceBuildId: roleMarkerAt(webMarkerPath, 'web')?.buildId ?? null,
    },
    roleNamespaces: {
      depsKey: templateManifest.depsKey,
      nodeKey: templateManifest.nodeKey,
      depsMarker: readJson(depsMarkerPath),
      nodeMarker: roleNodeMarker,
    },
    links: {
      current: pathLinkTarget(scenario.home, 'runtime/current'),
      nodeCurrent: pathLinkTarget(scenario.home, path.join('runtime', 'node', 'current')),
    },
    upgradeState: {
      first: state1,
      upgraded: state2,
    },
    runtimeIdentity: {
      supervisorBuildKey: supervisorKey,
      apiBuildKey: apiKey,
      releaseBuildKey: releaseKey,
      activeReleasePath: f4aStarted?.data?.activeReleasePath ?? null,
      commandLines: {
        supervisor: sanitizeValue(f4aSupervisorCommand, scenario.secrets, scenario.replacements),
        api: sanitizeValue(f4aApiCommand, scenario.secrets, scenario.replacements),
      },
    },
  };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`[runtime:verify] ${parsed.message}`);
    process.exit(64);
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }
  const host = `${process.platform}-${process.arch}`;
  if (parsed.platformLabel !== host) {
    console.error(
      `[runtime:verify] 真实执行需要宿主与 --platform 一致：当前 ${host}，目标 ${parsed.platformLabel}。未运行的平台命令：`,
    );
    for (const entry of unrunCommands()) {
      console.error(`- ${entry.target}:\n  ${entry.commands.join('\n  ')}`);
    }
    process.exit(1);
  }
  const archive = path.resolve(parsed.archiveArg ?? defaultArchivePath(parsed.platform, parsed.arch));
  if (!existsSync(archive)) {
    console.error(`[runtime:verify] 找不到便携运行时归档：${archive}`);
    console.error(
      `[runtime:verify] 先构建：pnpm runtime:stage --platform=${parsed.platform} --arch=${parsed.arch} --skip-web-build && pnpm runtime:dist --platform=${parsed.platform} --arch=${parsed.arch} --skip-stage`,
    );
    process.exit(1);
  }
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const evidenceDir = path.join(resolveEvidenceRoot(parsed.evidenceArg), runId);
  mkdirSync(evidenceDir, { recursive: true });
  const tempBase = mkdtempSync(path.join(os.tmpdir(), 'hermit-portable-acceptance-'));
  const template = path.join(tempBase, 'template-extracted');
  const startedAt = new Date().toISOString();
  const summary = {
    ok: false,
    runId,
    startedAt,
    platform: parsed.platformLabel,
    nodeVersion: process.version,
    buildKey: null,
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      osRelease: os.release(),
    },
    targetPlatform: parsed.platformLabel,
    archive: {
      path: sanitizeString(archive, [], [[repoRoot, '<REPO>']]),
      size: statSync(archive).size,
      sizeMB: Number((statSync(archive).size / (1024 * 1024)).toFixed(2)),
      sha256: sha256File(archive),
    },
    scenarios: {},
    unrunCommands: unrunCommands(),
    notes: [
      '真实归档场景使用隔离数据目录、隔离 CLAUDE_CONFIG_DIR/CODEX_HOME 与随机端口；未触碰正式 ~/.hermit-ai、LaunchAgents 或已安装应用。',
      '场景 4/6 的系统服务检查默认使用隔离目录里的假 launchctl 与 HERMIT_SERVICE_LAUNCH_AGENTS_DIR，不调用真实 launchd，也不读写 ~/Library/LaunchAgents；真实 macOS LaunchAgent 隔离验收用 `pnpm runtime:verify --real-service`（场景 6 追加）或 `pnpm runtime:verify-service --real-service` 单独执行。',
      '场景 1 做冷安装；场景 2–4 用解压出的真实归档预置共享 node/deps 缓存（clone/reflink/copy）避免重复复制数百 MB，安装命令仍从真实归档准备构建。',
      '场景 8 在 F4a 开归档上做冷安装并校验角色目录/发布锚点/单段 upgrade.json，再验证重复安装复用、现有启动路径与离线升级；在 F4a 关归档上校验旧布局不变且 F4a 开拒绝无 roleKeys 归档。健康角色身份字段与角色 API 命令行断言留给 B3。',
      '未执行任何真实模型回合；场景 3/4 使用 tests/fixtures/fake-claude-cli.mjs。',
      'K2/Kbad 两版本归档为基于真实归档的 ad-hoc 副本，仅修改 VERSION 与 .hermit-stage.json（F4a 角色归档同步更新 .hermit-release.json；坏包另改 server/src/index.ts）并同步重算 SHA256SUMS；安装端逐项校验通过，Kbad 由于启动失败触发回滚。',
    ],
    cleanup: { tempRemoved: false, processesStopped: [] },
  };
  let exitCode = 0;
  const scenariosById = {
    1: scenario1,
    2: scenario2,
    3: scenario3,
    4: scenario4,
    5: scenario5,
    6: scenario6,
    7: scenario7,
    8: scenario8,
  };
  let templateRoot = null;
  let templateManifest = null;
  let templateSums = null;
  const scenarioInstances = [];
  try {
    console.log(`[runtime:verify] 解压真实归档到隔离目录：${template}`);
    templateRoot = extractArchive(archive, template);
    templateManifest = readJson(path.join(templateRoot, '.hermit-stage.json'));
    templateSums = verifyArchiveSums(templateRoot);
    if (!templateSums.verified) {
      throw new Error(`真实归档 SHA256SUMS 校验失败：${JSON.stringify(templateSums.mismatches.slice(0, 5))}`);
    }
    if (templateManifest.launcher !== 'node' || !templateManifest.nodeKey || !templateManifest.nodeVersion) {
      throw new Error('真实归档 manifest 不是 node launcher 或缺少 nodeKey/nodeVersion');
    }
    summary.archive.manifest = templateManifest;
    summary.archive.sha256Sums = templateSums;
    summary.buildKey = templateManifest.buildKey;

    for (const id of parsed.scenarios) {
      console.log(`[runtime:verify] 运行场景 ${id} ...`);
      const port = await freePort();
      const scenario = new Scenario({
        id,
        base: tempBase,
        platform: parsed.platform,
        arch: parsed.arch,
        port,
      });
      scenarioInstances.push(scenario);
      const checks = createChecks();
      const scenarioStarted = Date.now();
      try {
        const runner = scenariosById[id];
        const evidence = await runner({
          scenario,
          template: templateRoot,
          templateManifest,
          templateSums,
          checks,
          evidenceDir,
          realService: parsed.realService,
        });
        summary.scenarios[id] = {
          ok: true,
          durationMs: Date.now() - scenarioStarted,
          checks: checks.checks,
          evidence,
        };
        writeFileSync(
          path.join(evidenceDir, `scenario${id}.json`),
          `${JSON.stringify(
            sanitizeValue(
              {
                ok: true,
                scenario: id,
                runId,
                durationMs: Date.now() - scenarioStarted,
                checks: checks.checks,
                evidence,
              },
              scenario.secrets,
              scenario.replacements,
            ),
            null,
            2,
          )}\n`,
        );
        scenario.cleanupTrackedProcesses();
        console.log(`[runtime:verify] 场景 ${id} 通过（${checks.checks.length} 项检查）`);
      } catch (error) {
        exitCode = 1;
        const message = error instanceof Error ? error.message : String(error);
        summary.scenarios[id] = {
          ok: false,
          durationMs: Date.now() - scenarioStarted,
          checks: checks.checks,
          error: sanitizeValue(message, scenario.secrets, scenario.replacements),
        };
        writeFileSync(
          path.join(evidenceDir, `scenario${id}.json`),
          `${JSON.stringify(
            sanitizeValue(
              {
                ok: false,
                scenario: id,
                runId,
                durationMs: Date.now() - scenarioStarted,
                checks: checks.checks,
                error: message,
              },
              scenario.secrets,
              scenario.replacements,
            ),
            null,
            2,
          )}\n`,
        );
        scenario.cleanupTrackedProcesses();
        console.error(
          `[runtime:verify] 场景 ${id} 失败：${sanitizeString(message, scenario.secrets, scenario.replacements)}`,
        );
        break;
      }
    }
    summary.ok = exitCode === 0;
  } catch (error) {
    exitCode = 1;
    summary.ok = false;
    summary.error = sanitizeString(
      error instanceof Error ? error.message : String(error),
      [],
      [
        [tempBase, '<TEMP>'],
        [repoRoot, '<REPO>'],
      ],
    );
    console.error(`[runtime:verify] 失败：${summary.error}`);
  } finally {
    for (const scenario of scenarioInstances) {
      try {
        scenario.cleanupTrackedProcesses();
      } catch {
        /* ignore */
      }
      const pids = [...scenario.trackedPids];
      summary.cleanup.processesStopped.push(...pids.map((pid) => ({ pid, aliveAfter: isAlive(pid) })));
    }
    await sleep(300);
    if (!parsed.keepTemp || summary.ok) {
      rmSync(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      summary.cleanup.tempRemoved = !existsSync(tempBase);
    } else {
      summary.cleanup.tempRemoved = false;
      summary.cleanup.keptTemp = '<TEMP>';
    }
    summary.finishedAt = new Date().toISOString();
    summary.durationMs = Date.parse(summary.finishedAt) - Date.parse(startedAt);
    const summaryPath = path.join(evidenceDir, 'summary.json');
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
    if (parsed.jsonPath) {
      mkdirSync(path.dirname(parsed.jsonPath), { recursive: true });
      writeFileSync(parsed.jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
      console.log(`[runtime:verify] 汇总 JSON：${parsed.jsonPath}`);
    }
    console.log(`[runtime:verify] ${summary.ok ? 'PASS' : 'FAIL'}；证据：${summaryPath}`);
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(
    `[runtime:verify] 未捕获错误：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exit(1);
});
