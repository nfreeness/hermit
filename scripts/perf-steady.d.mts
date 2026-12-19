export interface SteadyStatus {
  generation?: number;
  published?: { context?: number; sessions?: number; detail?: number };
  lastPublishAt?: number | null;
  listenersActive?: number;
  timers?: { timeouts?: number; intervals?: number; animationFrames?: number };
  domNodes?: number;
}

export interface SteadySample {
  listeners?: { active?: number };
  timers?: { timeouts?: number; intervals?: number; animationFrames?: number };
  domNodes?: number;
}

export interface QuietSignature {
  publishedSessions: number;
  publishedDetail: number;
  lastPublishAt: number | null;
  listenersActive: number;
  timers: { timeouts: number; intervals: number; animationFrames: number };
  domNodes: number;
}

export interface SteadyState {
  key: string;
  quietSince: number;
  ready: boolean;
}

export const STEADY_IGNORED_FIELDS: readonly string[];

export function hasInitialRender(status: SteadyStatus | null | undefined, beforeDetail: number): boolean;
export function quietSignature(status: SteadyStatus | null | undefined, sample?: SteadySample | null): QuietSignature;
export function signatureKey(signature: QuietSignature): string;
export function nextSteadyState(
  prev: { key: string; quietSince: number } | null | undefined,
  signature: QuietSignature,
  nowMs: number,
  options: { quietMs: number },
): SteadyState;
