import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createHostFs, type HostFs } from '../fs.js';
import type { HostPlatform } from '../identity.js';
import { buildLaunchAgentPlist } from './launchAgent.js';
import { buildSystemdUnit } from './systemdUnit.js';
import {
  buildTaskSchedulerXml,
  buildWindowsServiceScript,
  encodeTaskSchedulerXml,
  encodeWindowsServiceScript,
  escapePowerShellSingle,
  windowsServiceScriptArguments,
  windowsServiceScriptPath,
} from './taskScheduler.js';

/**
 * Service manager controller for the three host managers. Commands are built
 * and their output parsed by injectable runners; no real launchctl,
 * systemctl or schtasks is invoked by the package tests. Installation writes
 * definitions atomically with mode 0600; operation errors expose stable
 * reasons (e.g. `access_denied`) while log events/error codes for the CLI are
 * left to the integration slice.
 */

export type ServiceKind = 'launchd' | 'systemd' | 'schtasks';
export type ServiceState = 'unsupported' | 'not_installed' | 'installed_disabled' | 'installed_enabled' | 'unavailable';
export type ServiceUnsupportedReason = 'no_systemd' | 'no_launchd' | 'no_schtasks' | 'access_denied';

export interface ServiceStatus {
  state: ServiceState;
  kind: ServiceKind | null;
  label: string;
  reason?: string;
  /** The manager reports the job as running (same as managedRunning). */
  running?: boolean;
  /** The OS service manager currently runs the job for this home. */
  managedRunning?: boolean;
  /** Main process pid reported by the manager, when it exposes one. */
  pid?: number;
  lastResult?: string | null;
}

export interface ServiceDefinitionOptions {
  nodePath?: string;
  entryPath?: string;
  workingDirectory?: string;
  logsDir?: string;
  env?: Record<string, string>;
  description?: string;
  userId?: string;
}

export interface ServiceActionOutcome {
  ok: boolean;
  reason?: string;
  status?: ServiceStatus;
  stdout?: string;
  stderr?: string;
}

export interface ServiceCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

export interface ServiceCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string | number | null;
}

export type ServiceRunner = (command: ServiceCommand) => Promise<ServiceCommandResult>;

export interface ServiceControllerOptions {
  platform: HostPlatform;
  home: string;
  defaultHome?: string;
  uid?: number;
  launchAgentsDir?: string;
  systemdUserDir?: string;
  taskXmlDir?: string;
  runner?: ServiceRunner;
  fs?: HostFs;
  env?: NodeJS.ProcessEnv;
}

export interface ServiceController {
  readonly kind: ServiceKind | null;
  readonly label: string;
  /** Manager-facing task/unit/job name (same value as label). */
  readonly name: string;
  readonly definitionPath: string | null;
  serviceFilePath(): string | null;
  status(): Promise<ServiceStatus>;
  install(input?: ServiceDefinitionOptions): Promise<ServiceActionOutcome>;
  uninstall(): Promise<ServiceActionOutcome>;
  ensureStarted(): Promise<ServiceActionOutcome>;
  startService(): Promise<ServiceActionOutcome>;
  stopService(): Promise<ServiceActionOutcome>;
}

function serviceKindFor(platform: HostPlatform): ServiceKind {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd';
  return 'schtasks';
}

export function serviceHomeSuffix(home: string): string {
  return createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 8);
}

export function serviceLabel(platform: HostPlatform, home: string, defaultHome?: string): string {
  const defaultPath = path.resolve(defaultHome ?? path.join(homedir(), '.hermit-ai'));
  const isDefault = path.resolve(home) === defaultPath;
  const suffix = isDefault ? '' : `.${serviceHomeSuffix(home)}`;
  if (platform === 'darwin') return `dev.hermitai.server${suffix}`;
  if (platform === 'linux') {
    return isDefault ? 'hermit.service' : `hermit.${serviceHomeSuffix(home)}.service`;
  }
  return `Hermit Server${suffix}`;
}

export function parseLaunchctlPrint(stdout: string): {
  loaded: boolean;
  running: boolean;
  pid?: number;
  lastResult?: string;
} {
  const stateRunning = /(?:^|\n)\s*state\s*=\s*running\b/.test(stdout);
  const pidMatch = /(?:^|\n)\s*pid\s*=\s*(\d+)/.exec(stdout);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  const running = stateRunning || (pid !== undefined && pid > 0);
  const codeMatch = /last exit code\s*=\s*(-?\d+)/.exec(stdout);
  const lastResult = codeMatch?.[1] ?? undefined;
  return {
    loaded: stdout.trim().length > 0,
    running,
    ...(running && pid !== undefined ? { pid } : {}),
    ...(lastResult !== undefined ? { lastResult } : {}),
  };
}

export function parseSystemctlMainPid(stdout: string): number | null {
  const match = /(\d+)/.exec(stdout.trim());
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function parseSystemctlEnabled(stdout: string): 'enabled' | 'disabled' | null {
  const value = stdout.trim().toLowerCase();
  if (value === 'enabled' || value === 'enabled-runtime' || value === 'alias') return 'enabled';
  if (value === 'disabled' || value === 'masked' || value === 'static' || value === 'indirect' || value === 'linked') {
    return 'disabled';
  }
  return null;
}

export function parseSchtasksQuery(stdout: string): {
  enabled: boolean;
  running: boolean;
  lastResult?: string;
} {
  const enabledMatch = /Scheduled Task State:\s*(\w+)/i.exec(stdout) ?? /^Enabled:\s*(\w+)/im.exec(stdout);
  const statusMatch = /Status:\s*(\w+)/i.exec(stdout);
  const resultMatch = /Last (?:Run )?Result:\s*([^\r\n]+)/i.exec(stdout);
  const enabled = enabledMatch ? enabledMatch[1]!.toLowerCase() !== 'disabled' : true;
  const running = statusMatch ? statusMatch[1]!.toLowerCase() === 'running' : false;
  return {
    enabled,
    running,
    ...(resultMatch?.[1] ? { lastResult: resultMatch[1].trim() } : {}),
  };
}

const ACCESS_DENIED_RE =
  /access is denied|access denied|permission denied|拒绝访问|权限不足|0x80070005|E_ACCESSDENIED/i;
const NOT_FOUND_RE =
  /cannot find (?:the )?file|cannot find the task|does not exist|not found|no such file|找不到|不存在|ERROR_FILE_NOT_FOUND/i;

function isMissingCommand(result: ServiceCommandResult): boolean {
  return result.code === 'ENOENT' || result.code === 'ENOTFOUND';
}

function isTimeout(result: ServiceCommandResult): boolean {
  return result.code === 'ETIMEDOUT' || result.code === 'timeout';
}

const COMMAND_TIMEOUT_MS = 15_000;

function isAccessDenied(result: ServiceCommandResult): boolean {
  return (
    /E_ACCESSDENIED/i.test(String(result.code)) ||
    ACCESS_DENIED_RE.test(result.stderr) ||
    ACCESS_DENIED_RE.test(result.stdout)
  );
}

function isNotFoundOutput(result: ServiceCommandResult): boolean {
  return NOT_FOUND_RE.test(result.stderr) || NOT_FOUND_RE.test(result.stdout);
}

function defaultRunner(command: ServiceCommand): Promise<ServiceCommandResult> {
  return new Promise((resolve) => {
    execFile(
      command.file,
      command.args,
      {
        encoding: 'utf8',
        env: command.env,
        maxBuffer: 8 * 1024 * 1024,
        timeout: COMMAND_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '', code: 0 });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { status?: number; killed?: boolean; signal?: string };
        const timedOut =
          failure.killed === true ||
          failure.code === 'ETIMEDOUT' ||
          (typeof failure.signal === 'string' && failure.signal.length > 0 && failure.code === undefined);
        resolve({
          ok: false,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: (typeof stderr === 'string' && stderr.length > 0 ? stderr : error.message) || '',
          code: timedOut ? 'ETIMEDOUT' : (failure.code ?? failure.status ?? null),
        });
      },
    );
  });
}

export function createServiceController(options: ServiceControllerOptions): ServiceController {
  const platform = options.platform;
  const kind = serviceKindFor(platform);
  const home = path.resolve(options.home);
  const defaultHome = options.defaultHome ?? path.join(homedir(), '.hermit-ai');
  const label = serviceLabel(platform, home, defaultHome);
  const runner = options.runner ?? defaultRunner;
  const env = options.env ?? process.env;
  const hostFs = options.fs ?? createHostFs({ platform });
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const envLaunchAgents = env.HERMIT_SERVICE_LAUNCH_AGENTS_DIR?.trim();
  const launchAgentsDir =
    options.launchAgentsDir ?? (envLaunchAgents || path.join(homedir(), 'Library', 'LaunchAgents'));
  const systemdUserDir =
    options.systemdUserDir ??
    path.join(env.XDG_CONFIG_HOME?.trim() || path.join(homedir(), '.config'), 'systemd', 'user');
  const taskXmlDir = options.taskXmlDir ?? path.join(home, 'tmp');
  const plistPath = path.join(launchAgentsDir, `${label}.plist`);
  const unitPath = path.join(systemdUserDir, label);
  const definitionPath = platform === 'darwin' ? plistPath : platform === 'linux' ? unitPath : null;

  const defaultNodePath = path.join(
    home,
    'runtime',
    'node',
    'current',
    platform === 'win32' ? 'node.exe' : path.join('bin', 'node'),
  );
  const defaultEntryPath = path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts');
  const defaultWorkingDirectory = path.join(home, 'runtime', 'current', 'server');
  const defaultLogsDir = path.join(home, 'logs');

  let capability: { status: ServiceStatus | null } | null = null;

  const probeCapability = async (): Promise<ServiceStatus | null> => {
    if (capability) return capability.status;
    if (platform === 'darwin') {
      const result = await runner({ file: 'launchctl', args: ['version'] });
      if (result.ok) {
        capability = { status: null };
      } else if (isMissingCommand(result)) {
        capability = {
          status: { state: 'unsupported', kind, label, reason: 'no_launchd' satisfies ServiceUnsupportedReason },
        };
      } else if (isAccessDenied(result)) {
        capability = {
          status: { state: 'unsupported', kind, label, reason: 'access_denied' satisfies ServiceUnsupportedReason },
        };
      } else {
        capability = {
          status: { state: 'unavailable', kind, label, reason: isTimeout(result) ? 'probe_timeout' : 'probe_failed' },
        };
      }
    } else if (platform === 'linux') {
      const result = await runner({ file: 'systemctl', args: ['--user', 'show-environment'] });
      if (result.ok) {
        capability = { status: null };
      } else if (
        isMissingCommand(result) ||
        /failed to connect to bus|not been booted with systemd|no medium found|systemd.*not running/i.test(
          `${result.stderr}\n${result.stdout}`,
        )
      ) {
        capability = {
          status: { state: 'unsupported', kind, label, reason: 'no_systemd' satisfies ServiceUnsupportedReason },
        };
      } else if (isAccessDenied(result)) {
        capability = {
          status: { state: 'unsupported', kind, label, reason: 'access_denied' satisfies ServiceUnsupportedReason },
        };
      } else {
        capability = {
          status: { state: 'unavailable', kind, label, reason: isTimeout(result) ? 'probe_timeout' : 'probe_failed' },
        };
      }
    } else {
      capability = { status: null };
    }
    return capability.status;
  };

  const buildDefinition = (input: ServiceDefinitionOptions = {}): string => {
    const common = {
      nodePath: input.nodePath ?? defaultNodePath,
      entryPath: input.entryPath ?? defaultEntryPath,
      workingDirectory: input.workingDirectory ?? defaultWorkingDirectory,
      logsDir: input.logsDir ?? defaultLogsDir,
      env: input.env,
      description: input.description,
    };
    if (platform === 'darwin') {
      return buildLaunchAgentPlist({
        label,
        nodePath: common.nodePath,
        entryPath: common.entryPath,
        workingDirectory: common.workingDirectory,
        logsDir: common.logsDir,
        ...(common.env ? { env: common.env } : {}),
      });
    }
    if (platform === 'linux') {
      return buildSystemdUnit({
        description: common.description,
        unitName: label,
        nodePath: common.nodePath,
        entryPath: common.entryPath,
        workingDirectory: common.workingDirectory,
        ...(common.env ? { env: common.env } : {}),
      });
    }
    const scriptPath = windowsServiceScriptPath(home);
    return buildTaskSchedulerXml({
      description: common.description,
      ...(input.userId ? { userId: input.userId } : {}),
      nodePath: common.nodePath,
      entryPath: common.entryPath,
      workingDirectory: common.workingDirectory,
      command: 'powershell.exe',
      arguments: windowsServiceScriptArguments(scriptPath),
    });
  };

  const mapFailureReason = (result: ServiceCommandResult, preferred: string): string => {
    if (isAccessDenied(result)) return 'access_denied';
    if (isTimeout(result)) return 'timeout';
    if (platform === 'linux' && isMissingCommand(result)) return 'no_systemd';
    if (platform === 'darwin' && isMissingCommand(result)) return 'no_launchd';
    if (platform === 'win32' && isMissingCommand(result)) return 'no_schtasks';
    return preferred;
  };

  const status = async (): Promise<ServiceStatus> => {
    const unsupported = await probeCapability();
    if (unsupported) return unsupported;

    if (platform === 'darwin') {
      if (!existsSync(plistPath)) return { state: 'not_installed', kind, label };
      const result = await runner({ file: 'launchctl', args: ['print', `gui/${uid}/${label}`] });
      if (result.ok) {
        const parsed = parseLaunchctlPrint(result.stdout);
        return {
          state: 'installed_enabled',
          kind,
          label,
          running: parsed.running,
          managedRunning: parsed.running,
          ...(parsed.pid !== undefined ? { pid: parsed.pid } : {}),
          ...(parsed.lastResult !== undefined ? { lastResult: parsed.lastResult } : {}),
        };
      }
      if (isMissingCommand(result)) return { state: 'unsupported', kind, label, reason: 'no_launchd' };
      if (isAccessDenied(result)) return { state: 'unsupported', kind, label, reason: 'access_denied' };
      if (isNotFoundOutput(result) || /could not find service/i.test(`${result.stderr}\n${result.stdout}`)) {
        return { state: 'installed_disabled', kind, label, running: false };
      }
      return { state: 'unavailable', kind, label, reason: 'query_failed' };
    }

    if (platform === 'linux') {
      if (!existsSync(unitPath)) return { state: 'not_installed', kind, label };
      const enabledResult = await runner({ file: 'systemctl', args: ['--user', 'is-enabled', label] });
      if (isMissingCommand(enabledResult)) return { state: 'unsupported', kind, label, reason: 'no_systemd' };
      if (isAccessDenied(enabledResult)) return { state: 'unsupported', kind, label, reason: 'access_denied' };
      const enabledState = parseSystemctlEnabled(enabledResult.stdout);
      if (!enabledState) {
        if (isNotFoundOutput(enabledResult)) return { state: 'not_installed', kind, label };
        return { state: 'unavailable', kind, label, reason: 'query_failed' };
      }
      const activeResult = await runner({ file: 'systemctl', args: ['--user', 'is-active', label] });
      const activeStatus = activeResult.stdout.trim();
      const running = activeResult.ok && (activeStatus === 'active' || activeStatus === 'activating');
      let pid: number | undefined;
      if (running) {
        const show = await runner({
          file: 'systemctl',
          args: ['--user', 'show', label, '--property=MainPID', '--value'],
        });
        if (show.ok) {
          const parsedPid = parseSystemctlMainPid(show.stdout);
          if (parsedPid !== null) pid = parsedPid;
        }
      }
      const lastResult = !activeResult.ok && activeStatus.length > 0 ? activeStatus : undefined;
      return {
        state: enabledState === 'enabled' ? 'installed_enabled' : 'installed_disabled',
        kind,
        label,
        running,
        managedRunning: running,
        ...(pid !== undefined ? { pid } : {}),
        ...(lastResult !== undefined ? { lastResult } : {}),
      };
    }

    const query = await runner({ file: 'schtasks', args: ['/Query', '/TN', label, '/FO', 'LIST', '/V'] });
    if (query.ok) {
      const parsed = parseSchtasksQuery(query.stdout);
      return {
        state: parsed.enabled ? 'installed_enabled' : 'installed_disabled',
        kind,
        label,
        running: parsed.running,
        managedRunning: parsed.running,
        ...(parsed.lastResult !== undefined ? { lastResult: parsed.lastResult } : {}),
      };
    }
    if (isMissingCommand(query)) {
      return { state: 'unsupported', kind, label, reason: 'no_schtasks' satisfies ServiceUnsupportedReason };
    }
    if (isAccessDenied(query)) {
      return { state: 'unsupported', kind, label, reason: 'access_denied' satisfies ServiceUnsupportedReason };
    }
    if (isNotFoundOutput(query)) return { state: 'not_installed', kind, label };
    return { state: 'unavailable', kind, label, reason: 'query_failed' };
  };

  const install = async (input: ServiceDefinitionOptions = {}): Promise<ServiceActionOutcome> => {
    const unsupported = await probeCapability();
    if (unsupported) return { ok: false, reason: unsupported.reason ?? unsupported.state, status: unsupported };
    try {
      if (platform === 'darwin') {
        const definition = buildDefinition(input);
        hostFs.atomicWriteFile(plistPath, definition, { mode: 0o600 });
        const printResult = await runner({ file: 'launchctl', args: ['print', `gui/${uid}/${label}`] });
        if (printResult.ok) {
          const bootout = await runner({ file: 'launchctl', args: ['bootout', `gui/${uid}/${label}`] });
          if (!bootout.ok && !isNotFoundOutput(bootout)) {
            return {
              ok: false,
              reason: mapFailureReason(bootout, 'command_failed'),
              stdout: bootout.stdout,
              stderr: bootout.stderr,
              status: await status(),
            };
          }
        }
        const bootstrap = await runner({
          file: 'launchctl',
          args: ['bootstrap', `gui/${uid}`, plistPath],
        });
        if (!bootstrap.ok) {
          return {
            ok: false,
            reason: mapFailureReason(bootstrap, 'command_failed'),
            stdout: bootstrap.stdout,
            stderr: bootstrap.stderr,
            status: await status(),
          };
        }
        const enable = await runner({ file: 'launchctl', args: ['enable', `gui/${uid}/${label}`] });
        if (!enable.ok) {
          return {
            ok: false,
            reason: mapFailureReason(enable, 'command_failed'),
            stdout: enable.stdout,
            stderr: enable.stderr,
            status: await status(),
          };
        }
        return { ok: true, status: await status() };
      }

      if (platform === 'linux') {
        const definition = buildDefinition(input);
        hostFs.atomicWriteFile(unitPath, definition, { mode: 0o600 });
        const reload = await runner({ file: 'systemctl', args: ['--user', 'daemon-reload'] });
        if (!reload.ok) {
          return {
            ok: false,
            reason: mapFailureReason(reload, 'command_failed'),
            stdout: reload.stdout,
            stderr: reload.stderr,
            status: await status(),
          };
        }
        const enable = await runner({ file: 'systemctl', args: ['--user', 'enable', label] });
        if (!enable.ok) {
          return {
            ok: false,
            reason: mapFailureReason(enable, 'command_failed'),
            stdout: enable.stdout,
            stderr: enable.stderr,
            status: await status(),
          };
        }
        return { ok: true, status: await status() };
      }

      const xml = buildDefinition(input);
      const scriptPath = windowsServiceScriptPath(home);
      const scriptContent = buildWindowsServiceScript({
        nodePath: input.nodePath ?? defaultNodePath,
        entryPath: input.entryPath ?? defaultEntryPath,
        workingDirectory: input.workingDirectory ?? defaultWorkingDirectory,
        ...(input.env ? { env: input.env } : {}),
      });
      const scriptExisted = existsSync(scriptPath);
      let previousScript: Buffer | null = null;
      if (scriptExisted) {
        try {
          previousScript = readFileSync(scriptPath);
        } catch {
          previousScript = null;
        }
      }
      const restoreScript = (): void => {
        try {
          if (scriptExisted && previousScript) {
            hostFs.atomicWriteFile(scriptPath, previousScript, { mode: 0o600 });
          } else if (!scriptExisted) {
            rmSync(scriptPath, { force: true });
          }
        } catch {
          /* best effort script rollback */
        }
      };
      const tempFile = path.join(taskXmlDir, `hermit-service-${process.pid}-${randomBytes(4).toString('hex')}.xml`);
      try {
        hostFs.atomicWriteFile(scriptPath, encodeWindowsServiceScript(scriptContent), { mode: 0o600 });
        hostFs.atomicWriteFile(tempFile, encodeTaskSchedulerXml(xml), { mode: 0o600 });
        let create = await runner({ file: 'schtasks', args: ['/Create', '/TN', label, '/XML', tempFile, '/F'] });
        if (!create.ok && isMissingCommand(create)) {
          const script = [
            `Register-ScheduledTask -TaskName '${escapePowerShellSingle(label)}'`,
            `-Xml (Get-Content -Raw -Encoding Unicode -LiteralPath '${escapePowerShellSingle(tempFile)}')`,
            '-Force | Out-Null',
          ].join(' ');
          create = await runner({
            file: 'powershell.exe',
            args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          });
        }
        if (!create.ok) {
          restoreScript();
          return {
            ok: false,
            reason: mapFailureReason(create, 'command_failed'),
            stdout: create.stdout,
            stderr: create.stderr,
            status: await status(),
          };
        }
        return { ok: true, status: await status() };
      } catch (error) {
        restoreScript();
        throw error;
      } finally {
        try {
          rmSync(tempFile, { force: true });
        } catch {
          /* best effort temp cleanup */
        }
      }
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      return {
        ok: false,
        reason: failure.code === 'EACCES' || failure.code === 'EPERM' ? 'access_denied' : 'write_failed',
        stderr: failure.message,
      };
    }
  };

  const uninstall = async (): Promise<ServiceActionOutcome> => {
    const unsupported = await probeCapability();
    if (unsupported) return { ok: false, reason: unsupported.reason ?? unsupported.state, status: unsupported };
    if (platform === 'darwin') {
      const bootout = await runner({ file: 'launchctl', args: ['bootout', `gui/${uid}/${label}`] });
      if (!bootout.ok && isMissingCommand(bootout)) {
        return { ok: false, reason: 'no_launchd', status: await status() };
      }
      if (!bootout.ok && isAccessDenied(bootout)) {
        return { ok: false, reason: 'access_denied', status: await status() };
      }
      try {
        rmSync(plistPath, { force: true });
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        return {
          ok: false,
          reason: failure.code === 'EACCES' || failure.code === 'EPERM' ? 'access_denied' : 'remove_failed',
          stderr: failure.message,
        };
      }
      return { ok: true, status: await status() };
    }
    if (platform === 'linux') {
      const disable = await runner({ file: 'systemctl', args: ['--user', 'disable', '--now', label] });
      if (!disable.ok && isMissingCommand(disable)) {
        return { ok: false, reason: 'no_systemd', status: await status() };
      }
      if (!disable.ok && isAccessDenied(disable)) {
        return { ok: false, reason: 'access_denied', status: await status() };
      }
      try {
        rmSync(unitPath, { force: true });
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        return {
          ok: false,
          reason: failure.code === 'EACCES' || failure.code === 'EPERM' ? 'access_denied' : 'remove_failed',
          stderr: failure.message,
        };
      }
      const reload = await runner({ file: 'systemctl', args: ['--user', 'daemon-reload'] });
      if (!reload.ok && isMissingCommand(reload)) {
        return { ok: false, reason: 'no_systemd', status: await status() };
      }
      return { ok: true, status: await status() };
    }
    const del = await runner({ file: 'schtasks', args: ['/Delete', '/TN', label, '/F'] });
    if (!del.ok) {
      if (isMissingCommand(del)) {
        return { ok: false, reason: 'no_schtasks', status: await status() };
      }
      if (isAccessDenied(del)) {
        return { ok: false, reason: 'access_denied', status: await status() };
      }
      if (!isNotFoundOutput(del)) {
        return {
          ok: false,
          reason: 'command_failed',
          stdout: del.stdout,
          stderr: del.stderr,
          status: await status(),
        };
      }
    }
    try {
      rmSync(windowsServiceScriptPath(home), { force: true });
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      return {
        ok: false,
        reason: failure.code === 'EACCES' || failure.code === 'EPERM' ? 'access_denied' : 'remove_failed',
        stderr: failure.message,
      };
    }
    return { ok: true, status: await status() };
  };

  const start = async (): Promise<ServiceActionOutcome> => {
    const unsupported = await probeCapability();
    if (unsupported) return { ok: false, reason: unsupported.reason ?? unsupported.state, status: unsupported };

    if (platform === 'darwin') {
      if (!existsSync(plistPath)) {
        return { ok: false, reason: 'not_installed', status: { state: 'not_installed', kind, label } };
      }
      const result = await runner({ file: 'launchctl', args: ['kickstart', `gui/${uid}/${label}`] });
      if (result.ok) {
        return {
          ok: true,
          status: { state: 'installed_enabled', kind, label, running: true, managedRunning: true },
        };
      }
      return {
        ok: false,
        reason: mapFailureReason(result, 'command_failed'),
        stdout: result.stdout,
        stderr: result.stderr,
        status: await status(),
      };
    }
    if (platform === 'linux') {
      if (!existsSync(unitPath)) {
        return { ok: false, reason: 'not_installed', status: { state: 'not_installed', kind, label } };
      }
      const result = await runner({ file: 'systemctl', args: ['--user', 'start', label] });
      if (result.ok) {
        return { ok: true, status: { state: 'installed_enabled', kind, label, running: true, managedRunning: true } };
      }
      return {
        ok: false,
        reason: mapFailureReason(result, 'command_failed'),
        stdout: result.stdout,
        stderr: result.stderr,
        status: await status(),
      };
    }
    const result = await runner({ file: 'schtasks', args: ['/Run', '/TN', label] });
    if (result.ok) {
      return { ok: true, status: { state: 'installed_enabled', kind, label, running: true, managedRunning: true } };
    }
    if (isMissingCommand(result)) {
      return { ok: false, reason: 'no_schtasks', status: await status() };
    }
    if (isNotFoundOutput(result)) {
      return { ok: false, reason: 'not_installed', status: { state: 'not_installed', kind, label } };
    }
    return {
      ok: false,
      reason: mapFailureReason(result, 'command_failed'),
      stdout: result.stdout,
      stderr: result.stderr,
      status: await status(),
    };
  };

  const stop = async (): Promise<ServiceActionOutcome> => {
    const unsupported = await probeCapability();
    if (unsupported) return { ok: false, reason: unsupported.reason ?? unsupported.state, status: unsupported };
    if (platform === 'darwin') {
      const result = await runner({ file: 'launchctl', args: ['kill', 'SIGTERM', `gui/${uid}/${label}`] });
      if (result.ok) {
        return { ok: true, status: { state: 'installed_enabled', kind, label, running: false, managedRunning: false } };
      }
      return {
        ok: false,
        reason: mapFailureReason(result, 'command_failed'),
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    if (platform === 'linux') {
      const result = await runner({ file: 'systemctl', args: ['--user', 'stop', label] });
      if (result.ok) {
        return { ok: true, status: { state: 'installed_enabled', kind, label, running: false, managedRunning: false } };
      }
      return {
        ok: false,
        reason: mapFailureReason(result, 'command_failed'),
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    const result = await runner({ file: 'schtasks', args: ['/End', '/TN', label] });
    if (result.ok) {
      return { ok: true, status: { state: 'installed_enabled', kind, label, running: false, managedRunning: false } };
    }
    return {
      ok: false,
      reason: mapFailureReason(result, 'command_failed'),
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };

  return {
    kind,
    label,
    name: label,
    definitionPath,
    serviceFilePath: () => definitionPath,
    status,
    install,
    uninstall,
    ensureStarted: start,
    startService: start,
    stopService: stop,
  };
}
