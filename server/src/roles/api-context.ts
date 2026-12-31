/**
 * Dependency-free bridge between the supervised API entry and the shared
 * server boot module. Imported statically by both sides; the concrete bridge
 * is installed by `roles/supervised-api.ts` before `server-boot.ts` loads.
 */
import type { SecurityStateSnapshot } from '../security/state.js';
import type { WriteLease } from '../supervisor/schema.js';

export interface ApiCounts {
  activeRuns: number;
  drainableRuns: number;
  activeTasks: number;
  activeTerminals: number;
}

export interface SupervisedApiBridge {
  readonly apiBootId: string;
  /** Pid of the Supervisor instance that owns `instance.lock`/`server.json` for this API. */
  readonly supervisorPid: number | null;
  isTrial(): boolean;
  bindCountsSource(getter: () => ApiCounts): void;
  setShutdownHandler(handler: (reason: string) => void): void;
  setSupervisorLostHandler(handler: () => void): void;
  /** S-e: bounded reconnect to a new Supervisor keeping apiBootId/pid/role. */
  reconnectUntil?(deadlineMs: number, shouldStop?: () => boolean): Promise<boolean>;
  reportEndpoint(recordedSocketPath: string): void;
  /** Last applied Supervisor security snapshot, or null before the first one. */
  securityState(): SecurityStateSnapshot | null;
  /** Ask the Supervisor to refresh the security state and return the applied snapshot. */
  refreshSecurity(force: boolean): Promise<SecurityStateSnapshot>;
  /** Ask the Supervisor for the remote-access status probe. */
  remoteStatus(owner: string, port: number, force: boolean): Promise<unknown>;
  markReady(): void;
  close(): void;

  /** Trial-only ready notice (never marks the API active/available). */
  markTrialReady(): void;
  getWriteLease(): WriteLease | null;
  setWriteLeaseHandler(handler: (lease: WriteLease) => void): void;
  /**
   * `api.grantWrite(G)` / granted push for this API: reload state, start
   * writers, then reply `api.activateWriter(G)`. Must be idempotent per epoch.
   */
  setWriteGrantHandler(handler: (epoch: number) => Promise<void>): void;
  /** `api.drainWrite(E)` / releasing push: flush and reply `api.releaseWrite(E)`. */
  setWriteDrainHandler(handler: (epoch: number) => Promise<void>): void;
  setWriteHeldHandler(handler: (epoch: number) => void): void;
  /**
   * Holder-only control-plane request carrying `apiBootId` + `writeEpoch`
   * (P2a pre-wires interrupted.ack / outbox.drained fencing).
   */
  requestHolderControl(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

let current: SupervisedApiBridge | null = null;

export function setSupervisedApiBridge(bridge: SupervisedApiBridge): void {
  current = bridge;
}

export function getSupervisedApiBridge(): SupervisedApiBridge | null {
  return current;
}
