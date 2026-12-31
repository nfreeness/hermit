/**
 * Dependency-free bridge between the supervised API entry and the shared
 * server boot module. Imported statically by both sides; the concrete bridge
 * is installed by `roles/supervised-api.ts` before `server-boot.ts` loads.
 */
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
