/**
 * Dependency-free bridge between the supervised API entry and the shared
 * server boot module. Imported statically by both sides; the concrete bridge
 * is installed by `roles/supervised-api.ts` before `server-boot.ts` loads.
 */
import type { SecurityStateSnapshot } from '../security/state.js';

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
  bindCountsSource(getter: () => ApiCounts): void;
  setShutdownHandler(handler: (reason: string) => void): void;
  setSupervisorLostHandler(handler: () => void): void;
  reportEndpoint(recordedSocketPath: string): void;
  /** Last applied Supervisor security snapshot, or null before the first one. */
  securityState(): SecurityStateSnapshot | null;
  /** Ask the Supervisor to refresh the security state and return the applied snapshot. */
  refreshSecurity(force: boolean): Promise<SecurityStateSnapshot>;
  /** Ask the Supervisor for the remote-access status probe. */
  remoteStatus(owner: string, port: number, force: boolean): Promise<unknown>;
  markReady(): void;
  close(): void;
}

let current: SupervisedApiBridge | null = null;

export function setSupervisedApiBridge(bridge: SupervisedApiBridge): void {
  current = bridge;
}

export function getSupervisedApiBridge(): SupervisedApiBridge | null {
  return current;
}
