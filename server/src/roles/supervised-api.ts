/**
 * Supervised API startup: read the Supervisor's recorded identity, complete
 * the internal IPC handshake, install the bridge, then load the shared server
 * boot module in supervised mode.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_PROTOCOL_EPOCH, PROTOCOL_EPOCH, serverCapabilitiesAtEpoch } from '@hermit/protocol';
import { STATE_DIR, ensureStateDir } from '../config.js';
import { IpcClient } from '../ipc/client.js';
import { selectIpcSocketCandidate } from '../ipc/paths.js';
import { BOOT_ID, createLogger } from '../logging/index.js';
import { processIdentityOf } from '../process/tree.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import { resolveServerRuntimeIdentity } from '../state/runtime-marker.js';
import { setAuditSink, type AuditSink } from '../state/audit.js';
import { ORIGIN_REJECTED_DEBOUNCE_MS } from '../supervisor/security.js';
import { readSupervisorState } from '../supervisor/state.js';
import { applyFailClosedAuthOverlay, setOriginRejectedHandler } from '../http/auth.js';
import {
  applySecurityStateSnapshot,
  isSecurityStateMessage,
  isSecurityStateSnapshot,
  type SecurityStateSnapshot,
} from '../security/state.js';
import { setSupervisedApiBridge, type ApiCounts, type SupervisedApiBridge } from './api-context.js';

export interface SupervisedApiOptions {
  /** Recorded IPC path override for tests; defaults to supervisor.json. */
  stateDir?: string;
}

const AUDIT_QUEUE_MAX_LINES = 2048;
const AUDIT_QUEUE_MAX_BYTES = 2 * 1024 * 1024;
const AUDIT_REQUEST_TIMEOUT_MS = 2000;

interface QueuedAudit {
  event: string;
  detail: Record<string, unknown>;
  bytes: number;
}

export class ApiBridge implements SupervisedApiBridge, AuditSink {
  readonly apiBootId = BOOT_ID;
  readonly supervisorPid: number | null;
  private countsGetter: (() => ApiCounts) | null = null;
  private shutdownHandler: ((reason: string) => void) | null = null;
  private pendingShutdown: string[] = [];
  private lostHandler: (() => void) | null = null;
  private lost = false;
  private closed = false;
  private ready = false;
  private statsTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private recordedSocketPath: string;
  private appliedSecurityVersion = 0;
  private latestSecurity: SecurityStateSnapshot | null = null;
  private auditQueue: QueuedAudit[] = [];
  private auditBytes = 0;
  private auditInflight = false;
  private auditClosed = false;
  private auditWaiters: Array<() => void> = [];
  private lastOriginRejectedAt = 0;

  constructor(
    private readonly client: IpcClient,
    socketPath: string,
    supervisorPid: number | null,
  ) {
    this.recordedSocketPath = socketPath;
    this.supervisorPid = supervisorPid;
    // Until the first Supervisor snapshot arrives, only loopback is trusted
    // and public mode stays on.
    applyFailClosedAuthOverlay();
    // Forwarded requests are checked in this process; report rejections back
    // so the Supervisor can re-probe instead of waiting for its periodic timer.
    setOriginRejectedHandler(() => this.handleOriginRejected());
    client.onMessage((raw) => this.onMessage(raw));
    client.onClose(() => {
      this.dropAuditQueue();
      if (this.closed) return;
      this.lost = true;
      this.lostHandler?.();
    });
  }

  /**
   * Debounced, fire-and-forget notice to the Supervisor: a clean 403 must not
   * wait for the probe, and a stream of bogus Origins must not flood IPC.
   */
  private handleOriginRejected(): void {
    if (this.closed || this.lost) return;
    const now = Date.now();
    if (now - this.lastOriginRejectedAt < ORIGIN_REJECTED_DEBOUNCE_MS) return;
    this.lastOriginRejectedAt = now;
    try {
      this.client.send({ type: 'security.origin_rejected', apiBootId: this.apiBootId, pid: process.pid });
    } catch {
      /* a closed channel must never turn a clean 403 into a 500 */
    }
  }

  private resolveAuditWaiters(): void {
    const waiters = this.auditWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private dropAuditQueue(): void {
    this.auditClosed = true;
    this.auditQueue.length = 0;
    this.auditBytes = 0;
    this.auditInflight = false;
    this.resolveAuditWaiters();
  }

  /**
   * Bounded fire-and-forget audit queue: the Supervisor is the only writer of
   * `audit.log`. A full queue or a failed IPC request drops the line rather
   * than blocking a request or shutdown.
   */
  record(event: string, detail: Record<string, unknown> = {}): void {
    if (this.auditClosed || this.lost || this.closed) return;
    const safeDetail =
      typeof detail === 'object' && detail !== null && !Array.isArray(detail)
        ? detail
        : ({} as Record<string, unknown>);
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify({ event, detail: safeDetail }));
    } catch {
      return;
    }
    if (this.auditQueue.length >= AUDIT_QUEUE_MAX_LINES || this.auditBytes + bytes > AUDIT_QUEUE_MAX_BYTES) return;
    this.auditQueue.push({ event, detail: safeDetail, bytes });
    this.auditBytes += bytes;
    this.pumpAudit();
  }

  /** Resolves once every queued audit line has been acked or dropped. */
  flush(): Promise<void> {
    if (this.auditClosed || this.lost || this.closed || (this.auditQueue.length === 0 && !this.auditInflight)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.auditWaiters.push(resolve);
      this.pumpAudit();
    });
  }

  private pumpAudit(): void {
    if (this.auditInflight) return;
    if (this.auditClosed || this.lost || this.closed) {
      this.resolveAuditWaiters();
      return;
    }
    const item = this.auditQueue.shift();
    if (!item) {
      this.resolveAuditWaiters();
      return;
    }
    this.auditBytes = Math.max(0, this.auditBytes - item.bytes);
    this.auditInflight = true;
    void this.client
      .request('audit.record', { event: item.event, detail: item.detail }, AUDIT_REQUEST_TIMEOUT_MS)
      .catch(() => undefined)
      .then(() => {
        this.auditInflight = false;
        if (this.auditClosed || this.lost || this.closed) {
          this.resolveAuditWaiters();
          return;
        }
        if (this.auditQueue.length === 0) this.resolveAuditWaiters();
        this.pumpAudit();
      });
  }

  private applySecurity(snapshot: SecurityStateSnapshot): void {
    // Messages are ordered on one connection, but a response to an older
    // refresh can race a newer push; never move backwards.
    if (snapshot.version <= this.appliedSecurityVersion) return;
    this.appliedSecurityVersion = snapshot.version;
    this.latestSecurity = snapshot;
    applySecurityStateSnapshot(snapshot);
  }

  private onMessage(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const message = raw as Record<string, unknown>;
    if (isSecurityStateMessage(raw)) {
      this.applySecurity(raw.snapshot);
      return;
    }
    if (message.type !== 'api.shutdown') return;
    const reason = typeof message.reason === 'string' ? message.reason : 'api';
    if (this.shutdownHandler) this.shutdownHandler(reason);
    else this.pendingShutdown.push(reason);
  }

  securityState(): SecurityStateSnapshot | null {
    return this.latestSecurity;
  }

  async refreshSecurity(force: boolean): Promise<SecurityStateSnapshot> {
    const result = await this.client.request('security.refresh', { force }, 15_000);
    if (!isSecurityStateSnapshot(result)) {
      throw Object.assign(new Error('内部安全状态响应无效'), { code: 'ipc_bad_response' });
    }
    this.applySecurity(result);
    return this.latestSecurity ?? result;
  }

  async remoteStatus(owner: string, port: number, force: boolean): Promise<unknown> {
    const result = await this.client.request('security.remoteStatus', { owner, port, force }, 20_000);
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw Object.assign(new Error('内部远程状态响应无效'), { code: 'ipc_bad_response' });
    }
    return result;
  }

  bindCountsSource(getter: () => ApiCounts): void {
    this.countsGetter = getter;
  }

  setShutdownHandler(handler: (reason: string) => void): void {
    this.shutdownHandler = handler;
    const pending = this.pendingShutdown.splice(0);
    for (const reason of pending) handler(reason);
  }

  setSupervisorLostHandler(handler: () => void): void {
    this.lostHandler = handler;
    if (this.lost) {
      this.lost = false;
      handler();
    }
  }

  reportEndpoint(recordedSocketPath: string): void {
    if (this.closed) return;
    this.recordedSocketPath = recordedSocketPath;
    this.client.send({
      type: 'api.endpoint',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: recordedSocketPath,
    });
  }

  markReady(): void {
    if (this.ready || this.closed) return;
    this.ready = true;
    // Send the first heartbeat before ready so the Supervisor's health cache is
    // already populated (with known zero counts) when the API turns available.
    this.sendStats();
    this.client.send({
      type: 'api.ready',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: this.recordedSocketPath,
    });
    this.statsTimer = setInterval(() => this.sendStats(), 1000);
    this.statsTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    setOriginRejectedHandler(null);
    this.dropAuditQueue();
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.client.close();
  }

  private sendStats(): void {
    if (this.closed) return;
    const counts = this.countsGetter?.() ?? {
      activeRuns: 0,
      drainableRuns: 0,
      activeTasks: 0,
      activeTerminals: 0,
    };
    this.seq += 1;
    this.client.send({
      type: 'api.stats',
      apiBootId: this.apiBootId,
      pid: process.pid,
      statsSeq: this.seq,
      activeRuns: counts.activeRuns,
      drainableRuns: counts.drainableRuns,
      activeTasks: counts.activeTasks,
      activeTerminals: counts.activeTerminals,
      activeExports: [],
    });
  }
}

export async function runSupervisedApi(options: SupervisedApiOptions = {}): Promise<void> {
  const stateDir = options.stateDir ?? STATE_DIR;
  ensureStateDir();
  const log = createLogger({}, 'server');
  const state = await readSupervisorState(stateDir);
  if (!state) {
    throw Object.assign(new Error('缺少有效的 runtime/supervisor.json'), { code: 'supervisor_state_invalid' });
  }
  const supervisorBootId = state.owner.bootId;
  const anchorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const runtimeIdentity = resolveServerRuntimeIdentity({
    entryPath: path.join(anchorDir, 'server', 'src', 'index.ts'),
    env: process.env,
  });
  const buildKey = runtimeIdentity.runtimeBuildKey ?? runtimeIdentity.buildId ?? state.supervisorBuildKey;
  const apiSocket = selectIpcSocketCandidate({ kind: 'api', apiBootId: BOOT_ID }, { stateDir });
  const protocolV2 = protocolV2Enabled(log);
  const epoch = protocolV2 ? PROTOCOL_EPOCH : BASELINE_PROTOCOL_EPOCH;
  const capabilities = [...serverCapabilitiesAtEpoch(epoch)];
  const processStart = processIdentityOf(process.pid)?.startToken;
  const client = await IpcClient.connect({
    stateDir,
    supervisorBootId,
    role: 'api',
    bootId: BOOT_ID,
    pid: process.pid,
    socketPath: state.ipcSocketPath,
    ...(processStart ? { processStart } : {}),
    buildKey,
    protocolEpoch: epoch,
    capabilities,
    apiSocketPath: apiSocket.recorded,
  });
  const bridge = new ApiBridge(client, apiSocket.recorded, state.owner.pid ?? null);
  setSupervisedApiBridge(bridge);
  // The Supervisor owns `audit.log`; this API forwards audit events over IPC.
  setAuditSink(bridge);
  await import('../server-boot.js');
}
