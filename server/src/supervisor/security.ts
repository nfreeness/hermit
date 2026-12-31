/**
 * Supervisor-owned security state: refresh public-mode/Origin allow-list from
 * the tailnet and serve state to the API worker over internal IPC.
 *
 * The Supervisor alone probes Tailscale/serve and computes the allow-list;
 * every API instance receives versioned `security.state` snapshots and cannot
 * refresh or widen the list on its own.
 */
import { syncActiveTokenFromFile } from '../http/auth.js';
import {
  refreshAllowedOrigins as defaultRefreshAllowedOrigins,
  remoteStatus as defaultRemoteStatus,
} from '../http/remote.js';
import { syncTokenCacheFromFile } from '../config.js';
import { buildSecurityStateSnapshot, type SecurityStateSnapshot } from '../security/state.js';
import { setOriginRejectedHandler } from '../http/auth.js';
import type { TailscaleStatus } from '../remote/probe.js';

export const SECURITY_REFRESH_ONLINE_MS = 60_000;
export const SECURITY_REFRESH_OFFLINE_MS = 15_000;
export const ORIGIN_REJECTED_DEBOUNCE_MS = 5_000;

export interface SecurityLog {
  logAlways(level: 'warn' | 'info', message: string, data?: Record<string, unknown>): void;
}

export interface SupervisorSecurityOptions {
  port: number;
  log: SecurityLog;
  /** Deliver a fresh snapshot to the active API connection, if any. */
  publish: (snapshot: SecurityStateSnapshot) => void;
  refreshAllowedOrigins?: (port: number, force?: boolean) => Promise<TailscaleStatus>;
  remoteStatus?: (owner: string, port: number, force?: boolean) => Promise<unknown>;
}

interface RefreshParams {
  force?: boolean;
}

interface RemoteStatusParams {
  owner: string;
  port?: number;
  force?: boolean;
}

function codedError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

export class SupervisorSecurity {
  private version = 0;
  private latest: SecurityStateSnapshot | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private lastOriginRejectedAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly refreshImpl: (port: number, force?: boolean) => Promise<TailscaleStatus>;
  private readonly remoteStatusImpl: (owner: string, port: number, force?: boolean) => Promise<unknown>;

  constructor(private readonly options: SupervisorSecurityOptions) {
    this.refreshImpl = options.refreshAllowedOrigins ?? defaultRefreshAllowedOrigins;
    this.remoteStatusImpl = options.remoteStatus ?? defaultRemoteStatus;
  }

  get currentVersion(): number {
    return this.version;
  }

  /** Current snapshot; before the first refresh it is the fail-closed default. */
  currentSnapshot(): SecurityStateSnapshot {
    if (!this.latest) {
      this.latest = buildSecurityStateSnapshot(++this.version);
    }
    return this.latest;
  }

  start(): void {
    setOriginRejectedHandler(() => this.handleOriginRejected());
    void this.refresh(false, 'startup').catch(() => undefined);
  }

  stop(): void {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    setOriginRejectedHandler(null);
  }

  private handleOriginRejected(): void {
    if (this.closed) return;
    const now = Date.now();
    if (now - this.lastOriginRejectedAt < ORIGIN_REJECTED_DEBOUNCE_MS) return;
    this.lastOriginRejectedAt = now;
    void this.refresh(true, 'origin_rejected').catch(() => undefined);
  }

  private schedule(delayMs: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) void this.refresh(false, 'timer').catch(() => undefined);
    }, delayMs);
    this.timer.unref?.();
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  refresh(force = false, reason?: string): Promise<SecurityStateSnapshot> {
    return this.serialize(() => this.doRefresh(force, reason));
  }

  private publishLatest(): SecurityStateSnapshot {
    const snapshot = buildSecurityStateSnapshot(++this.version);
    this.latest = snapshot;
    try {
      this.options.publish(snapshot);
    } catch {
      /* delivery failures surface as the API losing IPC, not here */
    }
    return snapshot;
  }

  private async doRefresh(force: boolean, reason?: string): Promise<SecurityStateSnapshot> {
    if (this.closed) return this.currentSnapshot();
    // The API may have rotated the owner token since the last probe; the HTTPS
    // self-probe authenticates with the current file token.
    syncTokenCacheFromFile();
    syncActiveTokenFromFile();
    let status: TailscaleStatus | null = null;
    let failed = false;
    try {
      status = await this.refreshImpl(this.options.port, force);
    } catch {
      failed = true;
    }
    const snapshot = this.publishLatest();
    if (failed || !status) {
      this.options.log.logAlways('warn', 'security_state_refreshed', {
        publicMode: snapshot.publicAccess.secretRequired,
        result: 'failed',
        ...(reason ? { reason } : {}),
      });
      this.schedule(SECURITY_REFRESH_OFFLINE_MS);
      return snapshot;
    }
    this.options.log.logAlways('info', 'security_state_refreshed', {
      publicMode: snapshot.publicAccess.secretRequired,
      result: 'ok',
      ...(reason ? { reason } : {}),
    });
    this.schedule(status.installed && !status.online ? SECURITY_REFRESH_OFFLINE_MS : SECURITY_REFRESH_ONLINE_MS);
    return snapshot;
  }

  async handleRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'security.refresh') {
      if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
        throw codedError('ipc_bad_params', 'security.refresh 参数无效');
      }
      const force = (params as RefreshParams | undefined)?.force;
      if (force !== undefined && typeof force !== 'boolean') {
        throw codedError('ipc_bad_params', 'security.refresh 参数无效');
      }
      return this.refresh(force === true, 'api_request');
    }
    if (method === 'security.remoteStatus') {
      if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        throw codedError('ipc_bad_params', 'security.remoteStatus 参数无效');
      }
      const { owner, port, force } = params as Partial<RemoteStatusParams>;
      if (typeof owner !== 'string' || owner.length === 0 || owner.length > 128) {
        throw codedError('ipc_bad_params', 'security.remoteStatus 参数无效');
      }
      if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
        throw codedError('ipc_bad_params', 'security.remoteStatus 参数无效');
      }
      if (force !== undefined && typeof force !== 'boolean') {
        throw codedError('ipc_bad_params', 'security.remoteStatus 参数无效');
      }
      return this.serialize(async () => {
        if (this.closed) return this.currentSnapshot();
        syncTokenCacheFromFile();
        syncActiveTokenFromFile();
        const targetPort = port ?? this.options.port;
        const status = await this.remoteStatusImpl(owner, targetPort, force === true);
        const snapshot = this.publishLatest();
        this.options.log.logAlways('info', 'security_state_refreshed', {
          publicMode: snapshot.publicAccess.secretRequired,
          result: 'ok',
          reason: 'remote_status',
        });
        this.schedule(SECURITY_REFRESH_ONLINE_MS);
        return status;
      });
    }
    throw codedError('ipc_unknown_method', `未知的内部方法：${method}`);
  }
}
