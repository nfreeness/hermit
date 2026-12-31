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
import { readSupervisorState } from '../supervisor/state.js';
import { applyFailClosedAuthOverlay } from '../http/auth.js';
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

class ApiBridge implements SupervisedApiBridge {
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
    client.onMessage((raw) => this.onMessage(raw));
    client.onClose(() => {
      if (this.closed) return;
      this.lost = true;
      this.lostHandler?.();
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
  await import('../server-boot.js');
}
