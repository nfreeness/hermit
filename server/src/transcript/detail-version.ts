/**
 * Content/meta version identity and the per-session content-order registry.
 *
 * `contentVersion` identifies the transcript file snapshot plus parser and
 * projection versions. `metaVersion` additionally includes inputs that can
 * change transcript-derived metadata without changing the parent file:
 * subagent files, recorded turn durations, settled tasks and resumed times.
 *
 * Registration is serialized on the main thread. The order assigned to a
 * version is immutable and strictly increasing across the epoch; only the
 * session's current latest version reuses its order. Old pending-target
 * validation allocations get a fresh order without moving the current pointer.
 */
import { createHash } from 'node:crypto';
import type { AgentBackend, ContentOrder, StateOrder } from '@hermit/protocol';
import { compareOrder, orderEquals } from '@hermit/protocol';
import { getDetailClock, initDetailClock, type DetailClock } from './detail-clock.js';
import {
  subagentDirectoryVersion,
  subagentDirectoryVersionAsync,
  transcriptFileVersion,
  transcriptFileVersionAsync,
} from './detail-etag.js';
import { turnDurationsDigest, type RecordedTurnDurations } from './turn-duration-overlay.js';

export const TAIL_PARSER_VERSION = 1;
export const TAIL_PROJECTION_SCHEMA_VERSION = 3;

export interface VersionInputs {
  fileIdentity: string;
  parserVersion: number;
  tailParserVersion?: number;
  projectionSchemaVersion?: number;
  /** Identity digest of the subagent directory snapshot ('' when not included). */
  subagentsDigest?: string;
  /** Digest of recorded turn durations ('' when none/not included). */
  turnDurationsDigest?: string;
  /** Digest of settled-task/resumed-times derived inputs ('' when none). */
  taskInputsDigest?: string;
  /** Any additional metadata input identity. */
  extraMetaDigest?: string;
}

export interface VersionRegistration {
  sessionId: string;
  backend?: AgentBackend;
  fileIdentity: string;
  contentVersion: string;
  metaVersion: string;
  epoch: string;
  contentOrder: ContentOrder;
  metaInputsDigest: string;
  registeredAt: number;
}

export interface RestoredVersion {
  metaVersion: string;
  contentOrder: ContentOrder;
  fileIdentity?: string;
  contentVersion?: string;
  backend?: AgentBackend;
}

const DIGEST_CACHE_MAX = 512;
const digestCache = new Map<string, string>();

function boundedDigest(kind: string, text: string): string {
  const key = `${kind}\u0000${text}`;
  const hit = digestCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU position.
    digestCache.delete(key);
    digestCache.set(key, hit);
    return hit;
  }
  const digest = createHash('sha256').update(text).digest('base64url');
  digestCache.set(key, digest);
  if (digestCache.size > DIGEST_CACHE_MAX) {
    const oldest = digestCache.keys().next().value;
    if (oldest !== undefined) digestCache.delete(oldest);
  }
  return digest;
}

export function contentVersionFor(input: VersionInputs): string {
  const parts = [
    input.fileIdentity,
    input.parserVersion,
    input.tailParserVersion ?? TAIL_PARSER_VERSION,
    input.projectionSchemaVersion ?? TAIL_PROJECTION_SCHEMA_VERSION,
  ];
  return boundedDigest('content-version', JSON.stringify(parts));
}

export function metaInputsDigestFor(input: VersionInputs): string {
  return boundedDigest(
    'meta-inputs',
    JSON.stringify([
      input.subagentsDigest ?? '',
      input.turnDurationsDigest ?? '',
      input.taskInputsDigest ?? '',
      input.extraMetaDigest ?? '',
    ]),
  );
}

export function metaVersionFor(contentVersion: string, metaInputsDigest: string): string {
  return boundedDigest('meta-version', JSON.stringify([contentVersion, metaInputsDigest]));
}

export function versionIdentityFor(input: VersionInputs): {
  contentVersion: string;
  metaInputsDigest: string;
  metaVersion: string;
} {
  const contentVersion = contentVersionFor(input);
  const metaInputsDigest = metaInputsDigestFor(input);
  return { contentVersion, metaInputsDigest, metaVersion: metaVersionFor(contentVersion, metaInputsDigest) };
}

/**
 * Capture the deterministic inputs shared by the read model, tail projection,
 * HTTP detail/tail responses and clients. Callers pair this with a snapshot
 * check proving the inputs did not change while the payload was produced.
 */
export function transcriptVersionInputs(input: {
  file: string | null | undefined;
  sessionId: string;
  parserVersion: number;
  tailParserVersion?: number;
  projectionSchemaVersion?: number;
  turnDurations?: RecordedTurnDurations;
  taskInputsDigest?: string;
  extraMetaDigest?: string;
}): VersionInputs {
  return {
    fileIdentity: input.file ? transcriptFileVersion(input.file) : 'missing',
    parserVersion: input.parserVersion,
    tailParserVersion: input.tailParserVersion ?? TAIL_PARSER_VERSION,
    projectionSchemaVersion: input.projectionSchemaVersion ?? TAIL_PROJECTION_SCHEMA_VERSION,
    subagentsDigest: subagentDirectoryVersion(input.file, input.sessionId),
    turnDurationsDigest: turnDurationsDigest(input.turnDurations),
    ...(input.taskInputsDigest ? { taskInputsDigest: input.taskInputsDigest } : {}),
    ...(input.extraMetaDigest ? { extraMetaDigest: input.extraMetaDigest } : {}),
  };
}

/** Async main-thread counterpart of {@link transcriptVersionInputs}. */
export async function transcriptVersionInputsAsync(input: {
  file: string | null | undefined;
  sessionId: string;
  parserVersion: number;
  tailParserVersion?: number;
  projectionSchemaVersion?: number;
  turnDurations?: RecordedTurnDurations;
  taskInputsDigest?: string;
  extraMetaDigest?: string;
}): Promise<VersionInputs> {
  const [fileIdentity, subagentsDigest] = await Promise.all([
    input.file ? transcriptFileVersionAsync(input.file) : Promise.resolve('missing'),
    subagentDirectoryVersionAsync(input.file, input.sessionId),
  ]);
  return {
    fileIdentity,
    parserVersion: input.parserVersion,
    tailParserVersion: input.tailParserVersion ?? TAIL_PARSER_VERSION,
    projectionSchemaVersion: input.projectionSchemaVersion ?? TAIL_PROJECTION_SCHEMA_VERSION,
    subagentsDigest,
    turnDurationsDigest: turnDurationsDigest(input.turnDurations),
    ...(input.taskInputsDigest ? { taskInputsDigest: input.taskInputsDigest } : {}),
    ...(input.extraMetaDigest ? { extraMetaDigest: input.extraMetaDigest } : {}),
  };
}

export function clearDigestCacheForTests(): void {
  digestCache.clear();
}

export interface RegistryPersistence {
  saveCurrent?(record: VersionRegistration): void;
  removeSession?(sessionId: string): void;
}

export class DetailVersionRegistry {
  private readonly current = new Map<string, VersionRegistration>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(
    private readonly clock: DetailClock = getDetailClock(),
    private readonly persistence: RegistryPersistence = {},
  ) {}

  get epoch(): string {
    return this.clock.epoch;
  }

  /** Allocate a dynamic order for one response/frame assembly. */
  nextStateOrder(): StateOrder {
    return this.clock.next();
  }

  /** Register the session's current content version, reusing the order only for the same current version. */
  registerCurrent(
    sessionId: string,
    input: VersionInputs,
    options: { metaVersion?: string } = {},
  ): VersionRegistration {
    const identity = versionIdentityFor(input);
    const metaVersion = options.metaVersion ?? identity.metaVersion;
    const existing = this.current.get(sessionId);
    if (
      existing &&
      existing.epoch === this.clock.epoch &&
      existing.metaVersion === metaVersion &&
      existing.contentVersion === identity.contentVersion
    ) {
      return existing;
    }
    const order = this.clock.next();
    const record: VersionRegistration = {
      sessionId,
      fileIdentity: input.fileIdentity,
      contentVersion: identity.contentVersion,
      metaVersion,
      epoch: order.epoch,
      contentOrder: order,
      metaInputsDigest: identity.metaInputsDigest,
      registeredAt: Date.now(),
    };
    this.current.set(sessionId, record);
    this.persistence.saveCurrent?.(record);
    return record;
  }

  /**
   * Register a version for pending-target validation. It never moves the
   * current pointer; when it equals the current version it reuses that order,
   * otherwise it allocates a new strictly greater order.
   */
  registerTarget(sessionId: string, input: VersionInputs, options: { metaVersion?: string } = {}): VersionRegistration {
    const identity = versionIdentityFor(input);
    const metaVersion = options.metaVersion ?? identity.metaVersion;
    const existing = this.current.get(sessionId);
    if (
      existing &&
      existing.epoch === this.clock.epoch &&
      existing.metaVersion === metaVersion &&
      existing.contentVersion === identity.contentVersion
    ) {
      return existing;
    }
    const order = this.clock.next();
    return {
      sessionId,
      fileIdentity: input.fileIdentity,
      contentVersion: identity.contentVersion,
      metaVersion,
      epoch: order.epoch,
      contentOrder: order,
      metaInputsDigest: identity.metaInputsDigest,
      registeredAt: Date.now(),
    };
  }

  /** Current version only when its order belongs to the clock's current epoch. */
  currentFor(sessionId: string): VersionRegistration | null {
    const record = this.current.get(sessionId);
    if (!record) return null;
    if (record.epoch !== this.clock.epoch || record.contentOrder.epoch !== this.clock.epoch) return null;
    return record;
  }

  peekCurrent(sessionId: string): VersionRegistration | null {
    return this.current.get(sessionId) ?? null;
  }

  /**
   * Restore a persisted mapping after a restart. An order from an older epoch
   * is kept as stale metadata only: callers must re-register in the current
   * epoch before sending any frame for the session.
   */
  restoreCurrent(sessionId: string, restored: RestoredVersion): boolean {
    if (restored.contentOrder.epoch !== this.clock.epoch) return false;
    const existing = this.current.get(sessionId);
    if (existing) {
      const cmp = compareOrder(existing.contentOrder, restored.contentOrder);
      if (cmp !== null && cmp >= 0) return false;
    }
    const contentVersion = restored.contentVersion ?? restored.metaVersion;
    const record: VersionRegistration = {
      sessionId,
      ...(restored.backend ? { backend: restored.backend } : {}),
      fileIdentity: restored.fileIdentity ?? '',
      contentVersion,
      metaVersion: restored.metaVersion,
      epoch: restored.contentOrder.epoch,
      contentOrder: restored.contentOrder,
      metaInputsDigest: '',
      registeredAt: Date.now(),
    };
    this.current.set(sessionId, record);
    return true;
  }

  /** Restore a persisted current mapping with a complete record. */
  restoreRecord(record: VersionRegistration): boolean {
    if (record.contentOrder.epoch !== this.clock.epoch) return false;
    const existing = this.current.get(record.sessionId);
    if (existing) {
      const cmp = compareOrder(existing.contentOrder, record.contentOrder);
      if (cmp !== null && cmp >= 0) return false;
    }
    this.current.set(record.sessionId, record);
    return true;
  }

  forget(sessionId: string): void {
    if (this.current.delete(sessionId)) this.persistence.removeSession?.(sessionId);
  }

  clear(): void {
    this.current.clear();
  }

  snapshotCurrent(): VersionRegistration[] {
    return [...this.current.values()];
  }

  isCurrentOrder(sessionId: string, metaVersion: string, contentOrder: ContentOrder): boolean {
    const record = this.currentFor(sessionId);
    return (
      record !== null &&
      record.metaVersion === metaVersion &&
      record.contentOrder.epoch === contentOrder.epoch &&
      orderEquals(record.contentOrder, contentOrder)
    );
  }

  /** Serialize async capture/register sequences for one session. */
  async withLock<T>(sessionId: string, run: () => Promise<T> | T): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => next);
    this.locks.set(sessionId, chained);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.locks.get(sessionId) === chained) this.locks.delete(sessionId);
    }
  }
}

let registry: DetailVersionRegistry | null = null;

export function initDetailVersions(
  clock: DetailClock = getDetailClock(),
  persistence?: RegistryPersistence,
): DetailVersionRegistry {
  if (registry) return registry;
  registry = new DetailVersionRegistry(clock, persistence);
  return registry;
}

/** Drop the in-memory version registry before re-opening on a new grant. */
export function resetDetailVersionsForWriter(): void {
  registry = null;
}

export function getDetailVersions(): DetailVersionRegistry {
  if (!registry) {
    // Boot initializes the clock and registry explicitly before serving.
    // Tests and other in-process callers may reach a route first; lazy init
    // keeps the same single shared registry/clock instead of throwing 500s.
    initDetailClock();
    registry = new DetailVersionRegistry(getDetailClock());
  }
  return registry;
}
