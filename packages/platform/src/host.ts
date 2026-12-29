import { homedir } from 'node:os';
import path from 'node:path';
import { createHostFs, type HostFs } from './fs.js';
import {
  createIdentityOps,
  type AsyncExec,
  type HostPlatform,
  type IdentityOps,
  type ProcReader,
  type SyncExec,
} from './identity.js';
import { createProcessOps, type KillFn, type ProcessOperations, type SpawnProcessFn } from './process.js';
import {
  createServiceController,
  type ServiceCommand,
  type ServiceCommandResult,
  type ServiceController,
  type ServiceRunner,
} from './service/manager.js';

export interface HostAdapterOptions {
  platform?: HostPlatform;
  exec?: AsyncExec;
  execSync?: SyncExec;
  fs?: HostFs;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  proc?: ProcReader;
  kill?: KillFn;
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  spawn?: SpawnProcessFn;
  pathExists?: (file: string) => boolean;
  warn?: (message: string) => void;
  home?: string;
  defaultHome?: string;
  uid?: number;
  service?: ServiceController;
  serviceRunner?: ServiceRunner;
  launchAgentsDir?: string;
  systemdUserDir?: string;
  taskXmlDir?: string;
}

export interface HostAdapter extends ProcessOperations {
  readonly fs: HostFs;
  readonly service: ServiceController;
}

function hostPlatform(): HostPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

function runnerFromExec(exec: AsyncExec, env: NodeJS.ProcessEnv): ServiceRunner {
  return async (command: ServiceCommand): Promise<ServiceCommandResult> => {
    try {
      const output = await exec(command.file, command.args, {
        env: command.env ?? env,
        timeoutMs: 15_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { ok: true, stdout: output.stdout, stderr: output.stderr, code: 0 };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      return {
        ok: false,
        stdout: typeof failure.stdout === 'string' ? failure.stdout : '',
        stderr: typeof failure.stderr === 'string' ? failure.stderr : failure.message,
        code: failure.code ?? null,
      };
    }
  };
}

export function createHostAdapter(options: HostAdapterOptions = {}): HostAdapter {
  const platform = options.platform ?? hostPlatform();
  const env = options.env ?? process.env;
  const identity: IdentityOps = createIdentityOps({
    platform,
    exec: options.exec,
    execSync: options.execSync,
    env,
    now: options.now,
    proc: options.proc,
    alive: options.alive,
  });
  const processOps: ProcessOperations = createProcessOps({
    platform,
    identity,
    exec: options.exec,
    execSync: options.execSync,
    env,
    now: options.now,
    proc: options.proc,
    kill: options.kill,
    alive: options.alive,
    sleep: options.sleep,
    spawn: options.spawn,
    pathExists: options.pathExists,
    warn: options.warn,
  });
  const fs = options.fs ?? createHostFs({ platform });
  const home = options.home ?? path.join(homedir(), '.hermit-ai');
  const defaultHome = options.defaultHome ?? path.join(homedir(), '.hermit-ai');
  const service =
    options.service ??
    createServiceController({
      platform,
      home,
      defaultHome,
      uid: options.uid,
      launchAgentsDir: options.launchAgentsDir,
      systemdUserDir: options.systemdUserDir,
      taskXmlDir: options.taskXmlDir,
      env,
      fs,
      runner: options.serviceRunner ?? (options.exec ? runnerFromExec(options.exec, env) : undefined),
    });
  return {
    ...processOps,
    fs,
    service,
  };
}
