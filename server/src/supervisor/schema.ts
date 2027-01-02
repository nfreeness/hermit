/**
 * Minimal P2a `runtime/supervisor.json` schema and validator.
 *
 * Kept dependency-free so entry dispatch can decide the F2a auto path before
 * loading any server boot module.
 */
import path from 'node:path';

export const SUPERVISOR_STATE_VERSION = 1;
export const SUPERVISOR_STATE_RELATIVE = 'runtime/supervisor.json';

export function supervisorStatePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), ...SUPERVISOR_STATE_RELATIVE.split('/'));
}

export interface SupervisorOwner {
  pid: number;
  bootId: string;
  startedAt: string;
  processStart?: string;
}

export interface ActiveRelease {
  /** Startup anchor directory the release was resolved from. */
  releaseAnchor: string;
  /** Placeholder build key for P2a; equals the anchor runtime identity. */
  releaseBuildKey: string;
  buildId: string;
  version: string;
  apiDir: string;
  webDir: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: 'node' | 'electron';
}

/**
 * Previous API+Web release pairing kept while a rollout is in flight (P3
 * writes/clears it; P2b only validates and carries a recorded value). All path
 * fields are relative to the state directory: `releaseAnchor` is
 * `runtime/<anchorDirName>`, `apiDir` is `runtime/api/<apiDirName>` (legacy
 * anchor layout: `runtime/<anchorDirName>`), `webDir` is `runtime/web/<webBuildKey>`
 * (legacy anchor layout: `runtime/<anchorDirName>/web/dist`).
 */
export interface RollbackTarget {
  releaseAnchor: string;
  releaseBuildKey: string;
  buildId: string;
  apiDir: string;
  webDir: string;
}

export interface SupervisorApiRecord {
  apiBootId: string;
  pid: number;
  processStart?: string;
  buildKey: string;
  state: 'starting' | 'ready' | 'draining' | 'stopped';
  socketPath?: string;
  startedAt?: string;
  rollbackTarget: RollbackTarget | null;
}

export interface WriteLeaseHolder {
  apiBootId: string;
  pid: number;
  buildKey: string;
}

export type WriteLeaseState = 'free' | 'granted' | 'held' | 'releasing';

export interface WriteLease {
  epoch: number;
  state: WriteLeaseState;
  holder: WriteLeaseHolder | null;
}

export interface HandoffRecord {
  state: 'stable' | 'prepared' | 'committed' | 'failed';
  [key: string]: unknown;
}

export type SupervisorRunnerState = 'trial' | 'active' | 'draining' | 'unresponsive' | 'retired' | 'dead';

export const SUPERVISOR_RUNNER_STATES: readonly SupervisorRunnerState[] = [
  'trial',
  'active',
  'draining',
  'unresponsive',
  'retired',
  'dead',
];

/** Cross-process proof that the active API consumed a generation's outbox to EOF. */
export interface RunnerOutboxDrained {
  observedThroughSeq: number;
  appliedCriticalSeq: number;
  drainedAt: string;
  apiBootId: string;
}

export interface SupervisorRunnerRecord {
  generation: number;
  buildKey: string;
  pid: number;
  processStart?: string;
  socketPath: string;
  startedAt: string;
  state: SupervisorRunnerState;
  unresponsiveFrom?: 'trial' | 'active' | 'draining';
  lastEventSeq?: number;
  lastHeartbeatAt?: string;
  retiredAt?: string;
  deadAt?: string;
  deathReason?: string;
  outboxDrained?: RunnerOutboxDrained;
}

/** Receipt returned with heartbeat responses/control acknowledgements once active exports are persisted. */
export interface ActiveExportsReceipt {
  activeExports: (string | number)[];
  activeExportsVersion: number;
  persisted: true;
}

export interface SupervisorState {
  version: 1;
  owner: SupervisorOwner;
  supervisorBuildKey: string;
  activeRelease: ActiveRelease;
  api: SupervisorApiRecord | null;
  runners: SupervisorRunnerRecord[];
  nextGeneration: number;
  writeLease: WriteLease;
  attempt: Record<string, unknown> | null;
  trial: Record<string, unknown> | null;
  handoff: HandoffRecord;
  lastRollback: Record<string, unknown> | null;
  ipcSocketPath: string;
  apiSocketPath: string | null;
  /** Generations whose outbox was left with unacked critical events after retirement/death. */
  outboxPendingReplay: number[];
  /** Generations the holder API reports as actively exporting (persisted whenever the set changes). */
  activeExports: (string | number)[];
  /** Monotonic version incremented on every persisted activeExports change; 0 for old files. */
  activeExportsVersion: number;
  /** True when the active export set is unknown (heartbeat timeout/no holder/startup); GC protects all. */
  activeExportsUnknown: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseOwner(raw: unknown): SupervisorOwner | null {
  if (!isRecord(raw)) return null;
  if (!isPositiveInt(raw.pid) || !isNonEmptyString(raw.bootId) || !isNonEmptyString(raw.startedAt)) return null;
  if (raw.processStart !== undefined && !isNonEmptyString(raw.processStart)) return null;
  return {
    pid: raw.pid,
    bootId: raw.bootId,
    startedAt: raw.startedAt,
    ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
  };
}

function parseActiveRelease(raw: unknown): ActiveRelease | null {
  if (!isRecord(raw)) return null;
  if (
    !isNonEmptyString(raw.releaseAnchor) ||
    !isString(raw.releaseBuildKey) ||
    !isString(raw.buildId) ||
    !isString(raw.version) ||
    !isNonEmptyString(raw.apiDir) ||
    !isNonEmptyString(raw.webDir)
  ) {
    return null;
  }
  for (const field of ['runtimeBuildKey', 'runtimeBuiltAt', 'runtimePlatform', 'runtimeArch'] as const) {
    if (raw[field] !== undefined && !isNonEmptyString(raw[field])) return null;
  }
  if (raw.runtimeLauncher !== undefined && raw.runtimeLauncher !== 'node' && raw.runtimeLauncher !== 'electron') {
    return null;
  }
  return {
    releaseAnchor: raw.releaseAnchor,
    releaseBuildKey: raw.releaseBuildKey,
    buildId: raw.buildId,
    version: raw.version,
    apiDir: raw.apiDir,
    webDir: raw.webDir,
    ...(typeof raw.runtimeBuildKey === 'string' ? { runtimeBuildKey: raw.runtimeBuildKey } : {}),
    ...(typeof raw.runtimeBuiltAt === 'string' ? { runtimeBuiltAt: raw.runtimeBuiltAt } : {}),
    ...(typeof raw.runtimePlatform === 'string' ? { runtimePlatform: raw.runtimePlatform } : {}),
    ...(typeof raw.runtimeArch === 'string' ? { runtimeArch: raw.runtimeArch } : {}),
    ...(raw.runtimeLauncher === 'node' || raw.runtimeLauncher === 'electron'
      ? { runtimeLauncher: raw.runtimeLauncher }
      : {}),
  };
}

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._@-]+$/;
const KEY_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Same sanitization as `safeDirSegment` in `@hermit/runtime/manifest`. */
function safeDirSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

/** Split a relative state-dir path into safe single segments; null on absolute/traversal input. */
function relativeSegments(value: unknown): string[] | null {
  if (!isNonEmptyString(value)) return null;
  if (value.includes('\\') || value.includes('\0') || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || !SAFE_SEGMENT_PATTERN.test(segment)) return null;
  }
  return segments;
}

/** Parse `<safeBuildId>-<platform>-<arch>-<key>`; returns the platform/arch parts or null. */
function parseAnchorSegments(
  anchorSeg: string,
  buildId: string,
  releaseBuildKey: string,
): {
  prefix: string;
  platform: string;
  arch: string;
} | null {
  const safeBuildId = safeDirSegment(buildId);
  const prefix = `${safeBuildId}-`;
  const suffix = `-${releaseBuildKey}`;
  if (!anchorSeg.startsWith(prefix) || !anchorSeg.endsWith(suffix)) return null;
  const middle = anchorSeg.slice(prefix.length, anchorSeg.length - suffix.length);
  const parts = middle.split('-');
  if (parts.length !== 2) return null;
  const [platform, arch] = parts;
  if (!platform || !arch || !/^[A-Za-z0-9_]+$/.test(platform) || !/^[A-Za-z0-9_]+$/.test(arch)) return null;
  return { prefix, platform, arch };
}

export function parseRollbackTarget(raw: unknown): RollbackTarget | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.buildId) || !SAFE_SEGMENT_PATTERN.test(raw.buildId)) return null;
  if (!isNonEmptyString(raw.releaseBuildKey) || !KEY_SEGMENT_PATTERN.test(raw.releaseBuildKey)) return null;
  const anchorSegments = relativeSegments(raw.releaseAnchor);
  if (!anchorSegments) return null;
  let anchorSeg: string;
  if (anchorSegments.length === 2 && anchorSegments[0] === 'runtime') {
    anchorSeg = anchorSegments[1] as string;
  } else if (anchorSegments.length === 1) {
    // Canonical form is `runtime/<anchorDirName>`; a bare single segment is accepted and normalized.
    anchorSeg = anchorSegments[0] as string;
  } else {
    return null;
  }
  const anchorParts = parseAnchorSegments(anchorSeg, raw.buildId, raw.releaseBuildKey);
  if (!anchorParts) return null;
  const releaseAnchor = `runtime/${anchorSeg}`;

  const apiSegments = relativeSegments(raw.apiDir);
  const webSegments = relativeSegments(raw.webDir);
  if (!apiSegments || !webSegments) return null;
  let layout: 'role' | 'legacy';
  if (apiSegments.length === 3 && apiSegments[0] === 'runtime' && apiSegments[1] === 'api') {
    const apiSeg = apiSegments[2] as string;
    const expectedPrefix = `${anchorParts.prefix}${anchorParts.platform}-${anchorParts.arch}-`;
    const expectedSuffix = `-${raw.releaseBuildKey}`;
    if (!apiSeg.startsWith(expectedPrefix) || !apiSeg.endsWith(expectedSuffix)) return null;
    const apiBuildKey = apiSeg.slice(expectedPrefix.length, apiSeg.length - expectedSuffix.length);
    if (!apiBuildKey || !KEY_SEGMENT_PATTERN.test(apiBuildKey)) return null;
    layout = 'role';
  } else if (apiSegments.length === 2 && apiSegments[0] === 'runtime' && apiSegments[1] === anchorSeg) {
    layout = 'legacy';
  } else {
    return null;
  }

  if (layout === 'role') {
    if (webSegments.length !== 3 || webSegments[0] !== 'runtime' || webSegments[1] !== 'web') return null;
    const webSeg = webSegments[2] as string;
    if (!KEY_SEGMENT_PATTERN.test(webSeg)) return null;
  } else if (
    !(
      webSegments.length === 4 &&
      webSegments[0] === 'runtime' &&
      webSegments[1] === anchorSeg &&
      webSegments[2] === 'web' &&
      webSegments[3] === 'dist'
    )
  ) {
    return null;
  }

  return {
    releaseAnchor,
    releaseBuildKey: raw.releaseBuildKey,
    buildId: raw.buildId,
    apiDir: apiSegments.join('/'),
    webDir: webSegments.join('/'),
  };
}

function parseApiRecord(raw: unknown): SupervisorApiRecord | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.apiBootId) || !isPositiveInt(raw.pid) || !isString(raw.buildKey)) return null;
  if (raw.state !== 'starting' && raw.state !== 'ready' && raw.state !== 'draining' && raw.state !== 'stopped') {
    return null;
  }
  if (raw.socketPath !== undefined && !isNonEmptyString(raw.socketPath)) return null;
  if (raw.startedAt !== undefined && !isNonEmptyString(raw.startedAt)) return null;
  if (raw.processStart !== undefined && !isNonEmptyString(raw.processStart)) return null;
  let rollbackTarget: RollbackTarget | null = null;
  if (raw.rollbackTarget === undefined) return null;
  if (raw.rollbackTarget !== null) {
    rollbackTarget = parseRollbackTarget(raw.rollbackTarget);
    if (!rollbackTarget) return null;
  }
  return {
    apiBootId: raw.apiBootId,
    pid: raw.pid,
    buildKey: raw.buildKey,
    state: raw.state,
    rollbackTarget,
    ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
    ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
    ...(typeof raw.startedAt === 'string' ? { startedAt: raw.startedAt } : {}),
  };
}

function parseLease(raw: unknown): WriteLease | null {
  if (!isRecord(raw)) return null;
  if (!isNonNegativeInt(raw.epoch)) return null;
  if (raw.state !== 'free' && raw.state !== 'granted' && raw.state !== 'held' && raw.state !== 'releasing') {
    return null;
  }
  let holder: WriteLeaseHolder | null = null;
  if (raw.holder !== null && raw.holder !== undefined) {
    if (!isRecord(raw.holder)) return null;
    if (!isNonEmptyString(raw.holder.apiBootId) || !isPositiveInt(raw.holder.pid) || !isString(raw.holder.buildKey)) {
      return null;
    }
    holder = {
      apiBootId: raw.holder.apiBootId,
      pid: raw.holder.pid,
      buildKey: raw.holder.buildKey,
    };
  }
  if (raw.state === 'held' && holder === null) return null;
  return { epoch: raw.epoch, state: raw.state, holder };
}

function parseHandoff(raw: unknown): HandoffRecord | null {
  if (!isRecord(raw)) return null;
  if (raw.state !== 'stable' && raw.state !== 'prepared' && raw.state !== 'committed' && raw.state !== 'failed') {
    return null;
  }
  return raw as HandoffRecord;
}

function parseRunnerState(raw: unknown): SupervisorRunnerState | null {
  return typeof raw === 'string' && (SUPERVISOR_RUNNER_STATES as readonly string[]).includes(raw)
    ? (raw as SupervisorRunnerState)
    : null;
}

function parseOutboxDrained(raw: unknown): RunnerOutboxDrained | null {
  if (!isRecord(raw)) return null;
  if (!isNonNegativeInt(raw.observedThroughSeq) || !isNonNegativeInt(raw.appliedCriticalSeq)) return null;
  if (!isNonEmptyString(raw.drainedAt) || !isNonEmptyString(raw.apiBootId)) return null;
  return {
    observedThroughSeq: raw.observedThroughSeq,
    appliedCriticalSeq: raw.appliedCriticalSeq,
    drainedAt: raw.drainedAt,
    apiBootId: raw.apiBootId,
  };
}

/** Strict per-item parsing of a `runners[]` entry; unknown extra fields are ignored. */
export function parseSupervisorRunnerRecord(raw: unknown): SupervisorRunnerRecord | null {
  if (!isRecord(raw)) return null;
  const state = parseRunnerState(raw.state);
  if (
    !isPositiveInt(raw.generation) ||
    !Number.isSafeInteger(raw.generation) ||
    !isNonEmptyString(raw.buildKey) ||
    !isPositiveInt(raw.pid) ||
    !isNonEmptyString(raw.socketPath) ||
    !isNonEmptyString(raw.startedAt) ||
    !state
  ) {
    return null;
  }
  for (const field of ['processStart', 'lastHeartbeatAt', 'retiredAt', 'deadAt', 'deathReason'] as const) {
    if (raw[field] !== undefined && !isNonEmptyString(raw[field])) return null;
  }
  let unresponsiveFrom: SupervisorRunnerRecord['unresponsiveFrom'];
  if (raw.unresponsiveFrom !== undefined) {
    if (raw.unresponsiveFrom !== 'trial' && raw.unresponsiveFrom !== 'active' && raw.unresponsiveFrom !== 'draining') {
      return null;
    }
    unresponsiveFrom = raw.unresponsiveFrom;
  }
  if (raw.lastEventSeq !== undefined && !isNonNegativeInt(raw.lastEventSeq)) return null;
  let outboxDrained: RunnerOutboxDrained | undefined;
  if (raw.outboxDrained !== undefined) {
    const parsed = parseOutboxDrained(raw.outboxDrained);
    if (!parsed) return null;
    outboxDrained = parsed;
  }
  return {
    generation: raw.generation,
    buildKey: raw.buildKey,
    pid: raw.pid,
    socketPath: raw.socketPath,
    startedAt: raw.startedAt,
    state,
    ...(unresponsiveFrom ? { unresponsiveFrom } : {}),
    ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
    ...(typeof raw.lastEventSeq === 'number' ? { lastEventSeq: raw.lastEventSeq } : {}),
    ...(typeof raw.lastHeartbeatAt === 'string' ? { lastHeartbeatAt: raw.lastHeartbeatAt } : {}),
    ...(typeof raw.retiredAt === 'string' ? { retiredAt: raw.retiredAt } : {}),
    ...(typeof raw.deadAt === 'string' ? { deadAt: raw.deadAt } : {}),
    ...(typeof raw.deathReason === 'string' ? { deathReason: raw.deathReason } : {}),
    ...(outboxDrained ? { outboxDrained } : {}),
  };
}

function parseGenerationList(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const generations: number[] = [];
  for (const item of raw) {
    if (!isPositiveInt(item) || !Number.isSafeInteger(item)) return null;
    generations.push(item);
  }
  return generations;
}

function parseActiveExports(raw: unknown): (string | number)[] | null {
  if (!Array.isArray(raw)) return null;
  const exports: (string | number)[] = [];
  for (const item of raw) {
    if (typeof item === 'string') exports.push(item);
    else if (typeof item === 'number' && Number.isFinite(item)) exports.push(item);
    else return null;
  }
  return exports;
}

/** Return a normalized state when structurally valid; null otherwise. */
export function parseSupervisorState(raw: unknown): SupervisorState | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== SUPERVISOR_STATE_VERSION) return null;
  const owner = parseOwner(raw.owner);
  if (!owner) return null;
  if (!isString(raw.supervisorBuildKey)) return null;
  const activeRelease = parseActiveRelease(raw.activeRelease);
  if (!activeRelease) return null;
  let api: SupervisorApiRecord | null = null;
  if (raw.api !== null && raw.api !== undefined) {
    api = parseApiRecord(raw.api);
    if (!api) return null;
  }
  if (!Array.isArray(raw.runners)) return null;
  const runners: SupervisorRunnerRecord[] = [];
  for (const item of raw.runners) {
    const record = parseSupervisorRunnerRecord(item);
    if (!record) return null;
    runners.push(record);
  }
  if (!isNonNegativeInt(raw.nextGeneration)) return null;
  const writeLease = parseLease(raw.writeLease);
  if (!writeLease) return null;
  if (raw.attempt !== null && raw.attempt !== undefined && !isRecord(raw.attempt)) return null;
  if (raw.trial !== null && raw.trial !== undefined && !isRecord(raw.trial)) return null;
  const handoff = parseHandoff(raw.handoff);
  if (!handoff) return null;
  if (raw.lastRollback !== null && raw.lastRollback !== undefined && !isRecord(raw.lastRollback)) return null;
  if (!isNonEmptyString(raw.ipcSocketPath)) return null;
  if (raw.apiSocketPath !== null && raw.apiSocketPath !== undefined && !isString(raw.apiSocketPath)) return null;
  let outboxPendingReplay: number[] = [];
  if (raw.outboxPendingReplay !== undefined) {
    const parsed = parseGenerationList(raw.outboxPendingReplay);
    if (!parsed) return null;
    outboxPendingReplay = parsed;
  }
  let activeExports: (string | number)[] = [];
  if (raw.activeExports !== undefined) {
    const parsed = parseActiveExports(raw.activeExports);
    if (!parsed) return null;
    activeExports = parsed;
  }
  let activeExportsVersion = 0;
  if (raw.activeExportsVersion !== undefined) {
    if (!isNonNegativeInt(raw.activeExportsVersion)) return null;
    activeExportsVersion = raw.activeExportsVersion;
  }
  let activeExportsUnknown = false;
  if (raw.activeExportsUnknown !== undefined) {
    if (typeof raw.activeExportsUnknown !== 'boolean') return null;
    activeExportsUnknown = raw.activeExportsUnknown;
  }
  return {
    version: SUPERVISOR_STATE_VERSION,
    owner,
    supervisorBuildKey: raw.supervisorBuildKey,
    activeRelease,
    api,
    runners,
    nextGeneration: raw.nextGeneration,
    writeLease,
    attempt: isRecord(raw.attempt) ? raw.attempt : null,
    trial: isRecord(raw.trial) ? raw.trial : null,
    handoff,
    lastRollback: isRecord(raw.lastRollback) ? raw.lastRollback : null,
    ipcSocketPath: raw.ipcSocketPath,
    apiSocketPath: typeof raw.apiSocketPath === 'string' ? raw.apiSocketPath : null,
    outboxPendingReplay,
    activeExports,
    activeExportsVersion,
    activeExportsUnknown,
  };
}

export function isValidSupervisorState(raw: unknown): boolean {
  return parseSupervisorState(raw) !== null;
}
