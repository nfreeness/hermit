export interface DevLaunchState {
  migrationCommitted: boolean;
  supervisorStateValid: boolean;
}

export interface DevLockRead {
  kind: 'missing' | 'ok' | 'invalid';
  value?: {
    app?: string;
    supervisorPid?: number;
    groups?: Array<{ pid: number; pgid: number; start: string }>;
    [key: string]: unknown;
  };
}

export function devSupervisorLockPath(stateDir: string): string;
export function productSupervisorStatePath(stateDir: string): string;
export function readDevLaunchState(stateDir: string): DevLaunchState;
export function devServerLaunch(
  env: Record<string, string | undefined>,
  state: DevLaunchState,
): {
  decision:
    | { kind: 'legacy' }
    | { kind: 'supervisor' }
    | { kind: 'reject'; code: string; reason: string; flags: string[] };
  invalidValue?: string;
  role: 'supervisor' | null;
  args: string[];
};
export function buildDevEnv<T extends Record<string, string | undefined>>(
  baseEnv: T,
  overrides: Record<string, string | undefined>,
): Record<string, string | undefined>;
export function readDevSupervisorLock(stateDir: string): DevLockRead;
export function removeDevSupervisorLockIfPid(stateDir: string, pid?: number): boolean;
export function releaseDevSupervisorLock(stateDir: string, pid?: number): boolean;
export function requestDevServerStop(
  port: number,
  token: string | null,
  options?: {
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    timeoutMs?: number;
  },
): Promise<{ ok: true; status: 200 } | { ok: false; status: number; reason?: 'no_token' | 'network_error' }>;
