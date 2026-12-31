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

  constructor(
    private readonly client: IpcClient,
    socketPath: string,
    supervisorPid: number | null,
  ) {
    this.recordedSocketPath = socketPath;
    this.supervisorPid = supervisorPid;
    client.onMessage((raw) => this.onMessage(raw));
    client.onClose(() => {
      if (this.closed) return;
      this.lost = true;
      this.lostHandler?.();
    });
  }

  private onMessage(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const message = raw as Record<string, unknown>;
    if (message.type !== 'api.shutdown') return;
    const reason = typeof message.reason === 'string' ? message.reason : 'api';
    if (this.shutdownHandler) this.shutdownHandler(reason);
    else this.pendingShutdown.push(reason);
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
    this.client.send({
      type: 'api.ready',
      apiBootId: this.apiBootId,
      pid: process.pid,
      socketPath: this.recordedSocketPath,
    });
    this.sendStats();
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
      seq: this.seq,
      activeRuns: counts.activeRuns,
      drainableRuns: counts.drainableRuns,
      activeTasks: counts.activeTasks,
      activeTerminals: counts.activeTerminals,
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
