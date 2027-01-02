/**
 * Supervised API startup: read the Supervisor's recorded identity, complete
 * the internal IPC handshake, install the bridge, then load the shared server
 * boot module in supervised mode.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiRuntimeMarker } from '@hermit/runtime/manifest';
import { BASELINE_PROTOCOL_EPOCH, PROTOCOL_EPOCH, serverAdvertisedCapabilities } from '@hermit/protocol';
import { STATE_DIR, ensureStateDir } from '../config.js';
import { roleLayoutOn } from '../feature-flags.js';
import { IpcClient } from '../ipc/client.js';
import { selectIpcSocketCandidate } from '../ipc/paths.js';
import { BOOT_ID, createLogger } from '../logging/index.js';
import { processIdentityOf } from '../process/tree.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import { readRoleRuntimeMarker, resolveServerRuntimeIdentity } from '../state/runtime-marker.js';
import { ROLE_KEY_ENV } from '../supervisor/role-keys.js';
import { setAuditSink, type AuditSink } from '../state/audit.js';
import { readSupervisorState } from '../supervisor/state.js';
import type { WriteLease, WriteLeaseHolder, WriteLeaseState } from '../supervisor/schema.js';
import {
  acceptWriteLease,
  beginGrantAcceptance,
  canWritePersistentState,
  clearGrantAcceptance,
  currentWriteIdentity,
  getWriterLease,
  installWriterGate,
  isWriterGateInstalled,
  markWriterDraining,
} from '../supervisor/writer-gate.js';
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
  /** Test seam: override the trial-mode classification. */
  trial?: boolean;
}

export interface ApiReconnectOptions {
  stateDir: string;
  supervisorBootId: string;
  buildKey: string;
  processStart?: string;
  protocolEpoch: number;
  capabilities: string[];
  apiSocketPath: string;
  apiMode: 'active' | 'trial';
}

/**
 * API-side Supervisor connection lifecycle:
 * - `connecting`: before the initial IPC client is bound;
 * - `connected`: initial Supervisor channel is live;
 * - `lost`: connection closed and no reconnect is in flight (lost handler runs);
 * - `reconnecting`: bounded reconnect poll against a new Supervisor owner;
 * - `recovered`: a new Supervisor handshake succeeded (write activation still
 *   waits for the replayed lease/grant);
 * - `exiting`: process is closing.
 */
export type ApiConnectionState = 'connecting' | 'connected' | 'lost' | 'reconnecting' | 'recovered' | 'exiting';

const AUDIT_QUEUE_MAX_LINES = 2048;
const AUDIT_QUEUE_MAX_BYTES = 2 * 1024 * 1024;
const AUDIT_REQUEST_TIMEOUT_MS = 2000;

interface QueuedAudit {
  event: string;
  detail: Record<string, unknown>;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLeaseMessage(raw: Record<string, unknown>): WriteLease | null {
  const epoch = raw.epoch;
  const state = raw.state;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) return null;
  if (state !== 'free' && state !== 'granted' && state !== 'held' && state !== 'releasing') return null;
  let holder: WriteLeaseHolder | null = null;
  if (raw.holder !== null && raw.holder !== undefined) {
    if (!isRecord(raw.holder)) return null;
    const { apiBootId, pid, buildKey } = raw.holder;
    if (typeof apiBootId !== 'string' || !apiBootId) return null;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof buildKey !== 'string') return null;
    holder = { apiBootId, pid, buildKey };
  }
  if (state === 'held' && holder === null) return null;
  return { epoch, state: state as WriteLeaseState, holder };
}

export class ApiBridge implements SupervisedApiBridge, AuditSink {
  readonly apiBootId = BOOT_ID;
  private currentSupervisorPid: number | null;
  private readonly trial: boolean;
  private client: IpcClient;
  private readonly reconnectOptions: ApiReconnectOptions | null;
  private currentSupervisorBootId: string;
  private connectionStateValue: ApiConnectionState = 'connecting';
  private reconnecting: Promise<boolean> | null = null;
  private countsGetter: (() => ApiCounts) | null = null;
  private shutdownHandler: ((reason: string) => void) | null = null;
  private pendingShutdown: string[] = [];
  private lostHandler: (() => void) | null = null;
  private lost = false;
  private closed = false;
  private ready = false;
  private trialReported = false;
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

  private leaseHandler: ((lease: WriteLease) => void) | null = null;
  private grantHandler: ((epoch: number) => Promise<void>) | null = null;
  private drainHandler: ((epoch: number) => Promise<void>) | null = null;
  private heldHandler: ((epoch: number) => void) | null = null;
  private pendingGrantEpoch: number | null = null;
  private pendingDrainEpoch: number | null = null;
  private grantedEpochRunning: number | null = null;
  private activatedEpoch: number | null = null;
  private drainEpochRunning: number | null = null;
  private drainRun: { epoch: number; promise: Promise<void> } | null = null;
  private drainedEpoch: number | null = null;
  private heldNotifiedEpoch: number | null = null;

  constructor(
    client: IpcClient,
    socketPath: string,
    supervisorPid: number | null,
    options: { trial?: boolean; reconnect?: ApiReconnectOptions } = {},
  ) {
    this.client = client;
    this.recordedSocketPath = socketPath;
    this.currentSupervisorPid = supervisorPid;
    this.trial = options.trial === true || process.env.HERMIT_API_MODE === 'trial';
    this.reconnectOptions = options.reconnect ?? null;
    this.currentSupervisorBootId = options.reconnect?.supervisorBootId ?? '';
    // Until the first Supervisor snapshot arrives, only loopback is trusted
    // and public mode stays on.
    applyFailClosedAuthOverlay();
    // Forwarded requests are checked in this process; report rejections back
    // so the Supervisor can re-probe instead of waiting for its periodic timer.
    setOriginRejectedHandler(() => this.handleOriginRejected());
    this.connectionStateValue = 'connected';
    this.bindClient(client);
  }

  private bindClient(client: IpcClient): void {
    client.onMessage((raw) => {
      if (this.client !== client) return;
      this.onMessage(raw);
    });
    client.onClose(() => {
      if (this.client !== client) return;
      this.onClientClosed();
    });
  }

  private isOnline(): boolean {
    return (
      !this.closed &&
      !this.lost &&
      (this.connectionStateValue === 'connected' || this.connectionStateValue === 'recovered')
    );
  }

  private onClientClosed(): void {
    this.dropAuditQueue();
    if (this.closed) return;
    const wasLost = this.lost;
    this.lost = true;
    this.connectionStateValue = 'lost';
    // A grant that arrived just before the disconnect must never become an
    // activation window while detached; the new Supervisor must replay it.
    clearGrantAcceptance();
    this.pendingGrantEpoch = null;
    this.pendingDrainEpoch = null;
    if (!wasLost) this.lostHandler?.();
  }

  isLost(): boolean {
    return this.lost;
  }

  connectionState(): ApiConnectionState {
    return this.connectionStateValue;
  }

  get supervisorPid(): number | null {
    return this.currentSupervisorPid;
  }

  /**
   * S-e bounded reconnect: while detached, poll `runtime/supervisor.json` for
   * a new owner bootId + IPC socket, then complete a fresh HMAC handshake
   * keeping this process's apiBootId/pid/role/mode. The new connection stays
   * read-only until that Supervisor replays the lease/grant.
   */
  reconnectUntil(deadlineMs: number, shouldStop?: () => boolean): Promise<boolean> {
    const opts = this.reconnectOptions;
    if (!opts || this.closed) return Promise.resolve(false);
    if (this.isOnline()) return Promise.resolve(true);
    if (this.reconnecting) return this.reconnecting;
    this.connectionStateValue = 'reconnecting';
    const attempt = async (): Promise<boolean> => {
      const retryMs = Math.max(20, Number(process.env.HERMIT_SE_RETRY_MS ?? 200) || 200);
      while (!this.closed && !(shouldStop?.() ?? false)) {
        if (this.isOnline()) {
          this.connectionStateValue = 'recovered';
          return true;
        }
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) break;
        let state: Awaited<ReturnType<typeof readSupervisorState>> = null;
        try {
          state = await readSupervisorState(opts.stateDir);
        } catch {
          state = null;
        }
        if (state?.owner?.bootId && state.ipcSocketPath) {
          const targetBootId = state.owner.bootId;
          if (targetBootId !== this.currentSupervisorBootId) {
            try {
              const next = await IpcClient.connect({
                stateDir: opts.stateDir,
                supervisorBootId: targetBootId,
                role: 'api',
                bootId: this.apiBootId,
                pid: process.pid,
                socketPath: state.ipcSocketPath,
                ...(opts.processStart ? { processStart: opts.processStart } : {}),
                buildKey: opts.buildKey,
                protocolEpoch: opts.protocolEpoch,
                capabilities: opts.capabilities,
                apiSocketPath: opts.apiSocketPath,
                apiMode: opts.apiMode,
                connectTimeoutMs: Math.max(50, Math.min(500, remaining)),
                connectRetryMs: 30,
                handshakeTimeoutMs: Math.max(100, Math.min(3_000, remaining)),
              });
              if (this.closed || shouldStop?.()) {
                next.close();
                return false;
              }
              const previous = this.client;
              this.client = next;
              this.currentSupervisorBootId = targetBootId;
              this.currentSupervisorPid = state.owner.pid ?? this.currentSupervisorPid;
              this.lost = false;
              this.connectionStateValue = 'recovered';
              this.auditClosed = false;
              this.auditInflight = false;
              // Tell the new Supervisor this is a recovered API before the
              // buffered security/lease snapshot triggers any write activation.
              next.send({ type: 'api.reconnected', apiBootId: this.apiBootId, pid: process.pid });
              this.bindClient(next);
              try {
                previous.close();
              } catch {
                /* already closed */
              }
              if (this.ready) this.reportReadyAfterReconnect();
              return true;
            } catch {
              /* new Supervisor not accepting yet; retry until deadline */
            }
          }
        }
        const wait = deadlineMs - Date.now();
        if (wait <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(retryMs, wait)));
      }
      if (this.closed) {
        this.connectionStateValue = 'exiting';
        return false;
      }
      if (this.lost) this.connectionStateValue = 'lost';
      return this.isOnline();
    };
    const pending = attempt().finally(() => {
      if (this.reconnecting === pending) this.reconnecting = null;
    });
    this.reconnecting = pending;
    return pending;
  }

  private reportReadyAfterReconnect(): void {
    if (!this.isOnline() || this.trial) return;
    this.sendStats();
    this.client.send({
      type: 'api.ready',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: this.recordedSocketPath,
    });
  }

  isTrial(): boolean {
    return this.trial;
  }

  getWriteLease(): WriteLease | null {
    return getWriterLease();
  }

  setWriteLeaseHandler(handler: (lease: WriteLease) => void): void {
    this.leaseHandler = handler;
    const current = getWriterLease();
    if (current) handler(current);
  }

  setWriteGrantHandler(handler: (epoch: number) => Promise<void>): void {
    this.grantHandler = handler;
    if (!this.isOnline()) return;
    const pending = this.pendingGrantEpoch;
    this.pendingGrantEpoch = null;
    if (pending !== null) void this.runGrant(pending);
  }

  setWriteDrainHandler(handler: (epoch: number) => Promise<void>): void {
    this.drainHandler = handler;
    if (!this.isOnline()) return;
    const pending = this.pendingDrainEpoch;
    this.pendingDrainEpoch = null;
    if (pending !== null) void this.runDrain(pending);
  }

  setWriteHeldHandler(handler: (epoch: number) => void): void {
    this.heldHandler = handler;
    if (this.heldNotifiedEpoch !== null && this.isOnline()) handler(this.heldNotifiedEpoch);
  }

  private handleOriginRejected(): void {
    if (this.closed || this.lost) return;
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

  private controlIdentity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const identity = currentWriteIdentity();
    const epoch = identity?.writeEpoch ?? getWriterLease()?.epoch ?? 0;
    return { ...overrides, apiBootId: this.apiBootId, writeEpoch: epoch };
  }

  private sendIdentity(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return this.controlIdentity(extra);
  }

  /**
   * Bounded fire-and-forget audit queue: the Supervisor is the only writer of
   * `audit.log`. A full queue or a failed IPC request drops the line rather
   * than blocking a request or shutdown. Trial and revoked APIs drop locally
   * (they are not allowed to write audit state).
   */
  record(event: string, detail: Record<string, unknown> = {}): void {
    if (this.auditClosed || this.lost || this.closed) return;
    if (this.trial) return;
    if (isWriterGateInstalled() && !canWritePersistentState()) return;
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
      .request(
        'audit.record',
        { ...this.sendIdentity(), event: item.event, detail: item.detail },
        AUDIT_REQUEST_TIMEOUT_MS,
      )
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
    if (snapshot.version <= this.appliedSecurityVersion) return;
    this.appliedSecurityVersion = snapshot.version;
    this.latestSecurity = snapshot;
    applySecurityStateSnapshot(snapshot);
  }

  private selfHolder(_epoch: number | null, fallback: WriteLeaseHolder | null): WriteLeaseHolder {
    return fallback ?? { apiBootId: this.apiBootId, pid: process.pid, buildKey: '' };
  }

  private applyLease(lease: WriteLease): void {
    if (this.trial) return;
    const accepted = acceptWriteLease(lease);
    this.leaseHandler?.(accepted);
    const isMe = accepted.holder?.apiBootId === this.apiBootId;
    if (isMe && accepted.state === 'granted') {
      this.ensureGrant(accepted.epoch);
    } else if (isMe && accepted.state === 'releasing') {
      this.ensureDrain(accepted.epoch);
    } else if (isMe && accepted.state === 'held') {
      if (this.heldNotifiedEpoch !== accepted.epoch) {
        this.heldNotifiedEpoch = accepted.epoch;
        this.heldHandler?.(accepted.epoch);
      }
    }
  }

  private onMessage(raw: unknown): void {
    if (this.closed || this.lost || !this.isOnline()) return;
    if (!isRecord(raw)) return;
    if (isSecurityStateMessage(raw)) {
      this.applySecurity(raw.snapshot);
      return;
    }
    const type = raw.type;
    if (type === 'api.writeLease') {
      const lease = parseLeaseMessage(raw);
      if (lease) this.applyLease(lease);
      return;
    }
    if (type === 'api.grantWrite') {
      if (this.trial) return;
      const epoch = raw.epoch;
      if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) return;
      const current = getWriterLease();
      if (current && epoch < current.epoch) return;
      if (current && epoch === current.epoch) {
        const mine = current.holder?.apiBootId === this.apiBootId;
        if (!mine) return;
        if (current.state === 'held' || current.state === 'releasing') return;
        if (current.state === 'granted') {
          this.ensureGrant(epoch);
          return;
        }
      }
      // `api.grantWrite(G)` is equivalent to the granted push for the holder.
      const fallback = current?.holder?.apiBootId === this.apiBootId ? current.holder : null;
      this.applyLease({
        epoch,
        state: 'granted',
        holder: this.selfHolder(epoch, fallback),
      });
      return;
    }
    if (type === 'api.drainWrite') {
      if (this.trial) return;
      const epoch = raw.epoch;
      if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0) return;
      const current = getWriterLease();
      if (current && epoch < current.epoch) return;
      if (current && epoch === current.epoch) {
        const mine = current.holder?.apiBootId === this.apiBootId;
        if (!mine) return;
        if (current.state === 'releasing') {
          this.ensureDrain(epoch);
          return;
        }
        if (current.state === 'held') {
          this.applyLease({ epoch, state: 'releasing', holder: current.holder });
          return;
        }
        if (current.state !== 'granted') return;
      }
      this.applyLease({
        epoch,
        state: 'releasing',
        holder: this.selfHolder(epoch, current?.holder?.apiBootId === this.apiBootId ? current.holder : null),
      });
      return;
    }
    if (type === 'api.shutdown') {
      const reason = typeof raw.reason === 'string' ? raw.reason : 'api';
      if (this.shutdownHandler) this.shutdownHandler(reason);
      else this.pendingShutdown.push(reason);
      return;
    }
  }

  private ensureGrant(epoch: number): void {
    if (this.trial || this.closed || this.lost || !this.isOnline()) return;
    if (this.grantedEpochRunning === epoch) return;
    if (!this.grantHandler) {
      this.pendingGrantEpoch = epoch;
      return;
    }
    void this.runGrant(epoch);
  }

  private async runGrant(epoch: number): Promise<void> {
    if (this.trial || this.closed || this.lost || !this.isOnline()) return;
    if (this.grantedEpochRunning === epoch) return;
    const alreadyActivated = this.activatedEpoch === epoch;
    this.grantedEpochRunning = epoch;
    try {
      if (!beginGrantAcceptance(epoch)) return;
      if (!alreadyActivated) {
        try {
          await this.grantHandler?.(epoch);
        } catch (error) {
          clearGrantAcceptance();
          if (!this.closed && !this.lost) {
            await this.client
              .request(
                'api.activateWriter',
                this.sendIdentity({
                  epoch,
                  ok: false,
                  reason: (error as Error)?.message ? 'activate_failed' : 'activate_failed',
                }),
                5_000,
              )
              .catch(() => undefined);
          }
          return;
        }
      }
      if (this.closed || this.lost) return;
      try {
        await this.client.request('api.activateWriter', this.sendIdentity({ epoch }), 20_000);
        this.activatedEpoch = epoch;
        if (this.heldNotifiedEpoch !== epoch) {
          this.heldNotifiedEpoch = epoch;
          this.heldHandler?.(epoch);
        }
      } catch {
        /* Supervisor lost or rejected: stay in the granted waiting state (S-e). */
      }
    } finally {
      this.grantedEpochRunning = null;
    }
  }

  private ensureDrain(epoch: number): void {
    if (this.trial || this.closed || this.lost || !this.isOnline()) return;
    if (this.drainEpochRunning === epoch) return;
    if (!this.drainHandler) {
      this.pendingDrainEpoch = epoch;
      return;
    }
    void this.runDrain(epoch);
  }

  private async runDrain(epoch: number): Promise<void> {
    if (this.trial || this.closed || this.lost || !this.isOnline()) return;
    if (this.drainRun?.epoch === epoch) {
      // Duplicate while the first drain is still flushing: wait for it, then
      // re-send the idempotent release reply (never release ahead of flush).
      await this.drainRun.promise;
      if (!this.closed && !this.lost) await this.sendReleaseWrite(epoch);
      return;
    }
    if (this.drainedEpoch === epoch) {
      if (!this.closed && !this.lost) await this.sendReleaseWrite(epoch);
      return;
    }
    if (this.drainEpochRunning === epoch) return;
    this.drainEpochRunning = epoch;
    markWriterDraining();
    const promise = (async () => {
      try {
        try {
          await this.drainHandler?.(epoch);
        } catch {
          /* still flush best-effort and reply so the Supervisor can recover */
        }
        // Wait for the Supervisor's audit ack before releasing write ownership.
        await this.flush();
        if (this.closed || this.lost) return;
        await this.sendReleaseWrite(epoch);
      } finally {
        this.drainEpochRunning = null;
        this.drainedEpoch = epoch;
      }
    })();
    this.drainRun = { epoch, promise };
    try {
      await promise;
    } finally {
      if (this.drainRun?.promise === promise) this.drainRun = null;
    }
  }

  private async sendReleaseWrite(epoch: number): Promise<void> {
    if (this.closed || this.lost) return;
    await this.client.request('api.releaseWrite', this.sendIdentity({ epoch }), 10_000).catch(() => undefined);
  }

  async requestHolderControl(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return this.client.request(method, this.sendIdentity(params), 10_000);
  }

  securityState(): SecurityStateSnapshot | null {
    return this.latestSecurity;
  }

  async refreshSecurity(force: boolean): Promise<SecurityStateSnapshot> {
    const result = await this.client.request('security.refresh', this.sendIdentity({ force }), 15_000);
    if (!isSecurityStateSnapshot(result)) {
      throw Object.assign(new Error('内部安全状态响应无效'), { code: 'ipc_bad_response' });
    }
    this.applySecurity(result);
    return this.latestSecurity ?? result;
  }

  async remoteStatus(owner: string, port: number, force: boolean): Promise<unknown> {
    const result = await this.client.request(
      'security.remoteStatus',
      this.sendIdentity({ owner, port, force }),
      20_000,
    );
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
    // Only a real connection event or a successful reconnect clears `lost`;
    // late registration just observes the existing lost state.
    if (this.lost && !this.closed) handler();
  }

  reportEndpoint(recordedSocketPath: string): void {
    if (this.closed) return;
    this.recordedSocketPath = recordedSocketPath;
    this.client.send({
      type: 'api.endpoint',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: recordedSocketPath,
      apiMode: this.trial ? 'trial' : 'active',
    });
  }

  markTrialReady(): void {
    if (this.closed || this.trialReported) return;
    this.trialReported = true;
    this.client.send({
      type: 'api.trialReady',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: this.recordedSocketPath,
    });
  }

  markReady(): void {
    if (this.ready || this.closed || this.trial) return;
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
    this.connectionStateValue = 'exiting';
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
    const lease = getWriterLease();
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
      writeLease: lease
        ? {
            epoch: lease.epoch,
            state: lease.state,
            holderApiBootId: lease.holder?.apiBootId ?? null,
          }
        : null,
    });
  }
}

export interface SupervisedApiBuildKeyInput {
  /** API role marker of the release directory, when present. */
  roleMarker: ApiRuntimeMarker | null;
  env: NodeJS.ProcessEnv;
  /** Legacy placeholder: runtime identity key, build id, or supervisor key. */
  fallbackBuildKey: string;
}

/**
 * API build key for the IPC hello. With F4a on and a role marker, the key is
 * the role identity passed by the Supervisor (`HERMIT_API_BUILD_KEY`); it is
 * never re-hashed and never falls back to the release/runtime key. Legacy
 * layout keeps the P2a placeholder.
 */
export function resolveSupervisedApiBuildKey(input: SupervisedApiBuildKeyInput): string {
  const { roleMarker, env, fallbackBuildKey } = input;
  if (!roleLayoutOn(env)) return fallbackBuildKey;
  if (!roleMarker) {
    if (env[ROLE_KEY_ENV.apiBuildKey]) {
      throw Object.assign(new Error('角色 API 缺少有效的角色 marker'), { code: 'api_role_marker_missing' });
    }
    return fallbackBuildKey;
  }
  const apiBuildKey = env[ROLE_KEY_ENV.apiBuildKey];
  if (typeof apiBuildKey !== 'string' || apiBuildKey.length === 0) {
    throw Object.assign(new Error('角色 API 缺少 HERMIT_API_BUILD_KEY'), { code: 'api_build_key_missing' });
  }
  if (apiBuildKey !== roleMarker.apiBuildKey || env[ROLE_KEY_ENV.releaseBuildKey] !== roleMarker.releaseBuildKey) {
    throw Object.assign(new Error('角色 API 构建键与角色 marker 不一致'), { code: 'api_build_key_mismatch' });
  }
  return apiBuildKey;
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
  const roleMarker = readRoleRuntimeMarker(anchorDir, 'api');
  const buildKey = resolveSupervisedApiBuildKey({
    roleMarker: roleMarker && roleMarker.role === 'api' ? roleMarker : null,
    env: process.env,
    fallbackBuildKey: runtimeIdentity.runtimeBuildKey ?? runtimeIdentity.buildId ?? state.supervisorBuildKey,
  });
  if (roleLayoutOn(process.env) && roleMarker && roleMarker.role === 'api') {
    // Role key and runtime/release key are distinct identities; whoever
    // resolves the runtime identity must report the release key, not the API key.
    if (runtimeIdentity.runtimeBuildKey !== roleMarker.releaseBuildKey) {
      throw Object.assign(new Error('角色 API 的 runtime 身份与发布键不一致'), { code: 'api_build_key_mismatch' });
    }
  }
  const apiSocket = selectIpcSocketCandidate({ kind: 'api', apiBootId: BOOT_ID }, { stateDir });
  const protocolV2 = protocolV2Enabled(log);
  const epoch = protocolV2 ? PROTOCOL_EPOCH : BASELINE_PROTOCOL_EPOCH;
  const capabilities = [...serverAdvertisedCapabilities(epoch)];
  const processStart = processIdentityOf(process.pid)?.startToken;
  const trial = options.trial === true || process.env.HERMIT_API_MODE === 'trial';
  installWriterGate(BOOT_ID);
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
    apiMode: trial ? 'trial' : 'active',
  });
  const bridge = new ApiBridge(client, apiSocket.recorded, state.owner.pid ?? null, {
    trial,
    reconnect: {
      stateDir,
      supervisorBootId,
      buildKey,
      ...(processStart ? { processStart } : {}),
      protocolEpoch: epoch,
      capabilities,
      apiSocketPath: apiSocket.recorded,
      apiMode: trial ? 'trial' : 'active',
    },
  });
  setSupervisedApiBridge(bridge);
  // The Supervisor owns `audit.log`; this API forwards audit events over IPC.
  setAuditSink(bridge);
  await import('../server-boot.js');
}
