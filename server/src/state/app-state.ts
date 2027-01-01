import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentBackend, ContentOrder, ContextUsage, PermissionMode } from '@hermit/protocol';
import { summarizeSessionTitle } from '../agent/session-title.js';
import { STATE_FILE, isPermissionMode, withFileLock } from '../config.js';
import { assertCanWritePersistentState, canWritePersistentState } from '../supervisor/writer-gate.js';

export interface SessionState {
  pinnedAt?: string;
  archivedAt?: string;
  /**
   * The runtime this conversation runs on. Recorded when Hermit starts the
   * session, so the backend is known before the first transcript row exists
   * and never has to be guessed from an id. A session cannot change it.
   */
  backend?: AgentBackend;
  /**
   * How Hermit learned of this session. `run` means one of Hermit's own runs
   * adopted the id; the record keeps the session listed and resumable until the
   * runtime's transcript has substantive content. External sessions have no
   * record.
   */
  origin?: 'run';
  /**
   * The id of the Hermit run that first adopted this session. Stable for the
   * life of the session across title changes, goal updates, restarts and run
   * TTL cleanup; cleared with the rest of the origin fields when the run no
   * longer owns the id.
   */
  originRunId?: string;
  /** Current project directory; follows an explicit native move of the session. */
  projectPath?: string;
  /** The opening prompt's one-line title until the transcript supplies its own. */
  titleSeed?: string;
  /** When Hermit's run adopted the session id (ISO). */
  createdAt?: string;
  /** Present means the session has something the reader has not acknowledged. */
  unreadAt?: string;
  /** Content order that must be confirmed before the unread mark is shown. */
  unreadContentOrder?: ContentOrder;
  /** Transcript turn id of the exposed unread (absent when unknown). */
  unreadTurnId?: string | null;
  /** Epoch of `unreadContentOrder`, kept explicit for diagnostics/migration. */
  unreadEpoch?: string;
  /**
   * A turn ended while tail-capable watchers were connected. Exposure waits
   * for the ready/no-tail terminal state instead of writing unreadAt at once.
   */
  unreadPending?: {
    epoch: string;
    targetTurnId?: string;
    targetContentOrder: ContentOrder;
    createdAt: string;
  };
  /**
   * The external waiting episode a visible window has already shown. The
   * reminder (sidebar dot, Dock badge, notification) is suppressed for exactly
   * this stay on the prompt; a new episode asks for attention again.
   */
  waitingAck?: string;
  model?: string | null;
  /** The effort the CLI was last observed to apply. */
  effort?: string | null;
  /** The effort the user picked in Hermit; null means no override. */
  preferredEffort?: string | null;
  /** Fast mode the CLI was last observed to apply. */
  fastMode?: boolean;
  /** Fast mode the user picked in Hermit; null means no override. */
  preferredFastMode?: boolean | null;
  /** Ultracode the CLI was last observed to apply. */
  ultracode?: boolean;
  /** Ultracode the user picked in Hermit; null means no override. */
  preferredUltracode?: boolean | null;
  /**
   * The session's permission mode, owned by Hermit. The transcript is a
   * fallback for sessions that predate this record; it cannot represent a
   * runtime switch or a plan approval's target, so it must not win once a
   * Hermit choice exists.
   */
  permissionMode?: PermissionMode | null;
  /** The mode plan is layered on; only meaningful while mode is `plan`. */
  planBaseMode?: PermissionMode | null;
  /** This session has used bypass, so plan approval may offer it. */
  bypassAvailable?: boolean;
  context?: ContextUsage | null;
  /**
   * Runner generation + monotonic session version of the runtime values above
   * (`permissionMode`/`planBaseMode`/`bypassAvailable`/`context`/`effort`).
   * Only a strictly newer pair may overwrite them.
   */
  runtimeStateVersion?: { generation: number; version: number };
  updatedAt?: string;
}

interface AppState {
  sessions: Record<string, SessionState>;
}

interface CommittedStore {
  sessions: Record<string, SessionState>;
  originIds: Set<string>;
}

interface DiskState {
  sessions: Record<string, SessionState>;
  hash: string | null;
  valid: boolean;
  missing: boolean;
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function buildStore(sessions: Record<string, SessionState>): CommittedStore {
  const originIds = new Set<string>();
  for (const [id, state] of Object.entries(sessions)) {
    if (state.origin === 'run') originIds.add(id);
  }
  return { sessions, originIds };
}

function normalizeSessions(raw: unknown): Record<string, SessionState> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, SessionState> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) out[id] = value as SessionState;
  }
  return out;
}

function parseDiskText(raw: string): DiskState {
  const hash = hashText(raw);
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { sessions: {}, hash, valid: false, missing: false };
    }
    const sessions = normalizeSessions((parsed as { sessions?: unknown }).sessions);
    return { sessions, hash, valid: true, missing: false };
  } catch {
    return { sessions: {}, hash, valid: false, missing: false };
  }
}

function readDisk(): DiskState {
  let raw: string;
  try {
    raw = readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { sessions: {}, hash: null, valid: true, missing: true };
    return { sessions: {}, hash: null, valid: false, missing: false };
  }
  return parseDiskText(raw);
}

async function readDiskAsync(): Promise<DiskState> {
  let raw: string;
  try {
    raw = await readFile(STATE_FILE, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { sessions: {}, hash: null, valid: true, missing: true };
    return { sessions: {}, hash: null, valid: false, missing: false };
  }
  return parseDiskText(raw);
}

/** Async atomic text write (0600, temp+rename, temp cleanup on failure). */
async function writeTextAtomicAsync(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    try {
      await unlink(temp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function cloneSessions(sessions: Record<string, SessionState>): Record<string, SessionState> {
  const out: Record<string, SessionState> = {};
  for (const [id, entry] of Object.entries(sessions)) out[id] = { ...entry };
  return out;
}

/**
 * Monotonic version of the committed app-state snapshot this process knows.
 * Local writes and externally observed changes both advance it; caches and
 * diagnostics use it as a stable invalidation signal.
 */
let stateVersion = 0;

/** Committed in-memory read cache. Reads only ever look here. */
let store: CommittedStore | null = null;
/** Content hash of the last state file this process wrote or observed. */
let lastFileHash: string | null = null;

const stats = {
  batches: 0,
  writes: 0,
  mutations: 0,
  externalSyncs: 0,
  echoesIgnored: 0,
};

export function getStateVersion(): number {
  return stateVersion;
}

export interface AppStateStats {
  version: number;
  sessions: number;
  originIds: number;
  queued: number;
  batches: number;
  writes: number;
  mutations: number;
  externalSyncs: number;
  echoesIgnored: number;
}

const EMPTY_STORE: CommittedStore = buildStore({});

function currentStore(): CommittedStore {
  return store ?? EMPTY_STORE;
}

/** Aggregate counters for diagnostics/perf snapshots; never exposes session data. */
export function appStateStats(): AppStateStats {
  const current = currentStore();
  return {
    version: stateVersion,
    sessions: Object.keys(current.sessions).length,
    originIds: current.originIds.size,
    queued: queue.length + (draining ? 1 : 0),
    ...stats,
  };
}

/**
 * Load the committed state and start watching external edits. Startup calls
 * this before serving; after that, reads stay in memory and external writes
 * arrive through the async watcher. Tests call it after dropping the store.
 */
export function initializeAppState(): void {
  if (store) return;
  const disk = readDisk();
  store = buildStore(disk.sessions);
  lastFileHash = disk.hash;
  ensureWatcher();
}

/** Read-only load for trial / pre-grant API boot: no watcher, no lock files. */
export function initializeAppStateReadOnly(): void {
  if (store) return;
  const disk = readDisk();
  store = buildStore(disk.sessions);
  lastFileHash = disk.hash;
}

/** Stop the external watcher before dropping write ownership. */
export function deactivateAppStateWriter(): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (watcher) {
    try {
      watcher.close();
    } catch {
      /* ignore */
    }
    watcher = null;
  }
}

/**
 * Writer activation (grantWrite reload): drop the read-only snapshot, close
 * any old watcher, read the file fresh and resume watching external edits.
 */
export function activateAppStateWriter(): void {
  deactivateAppStateWriter();
  const disk = readDisk();
  store = buildStore(disk.sessions);
  lastFileHash = disk.hash;
  stateVersion += 1;
  ensureWatcher();
}

/** Wait for all queued state mutations/external syncs to settle. */
export function flushAppState(): Promise<void> {
  return __flushStateQueueForTests();
}

/**
 * One disk read for the request-time overlay: committed state rows plus the
 * origin id set, so callers never scan every state entry to find run-originated
 * rows. The returned objects are read-only snapshots owned by the store.
 */
export function sessionStatesSnapshot(): { states: Record<string, SessionState>; originIds: Set<string> } {
  const current = currentStore();
  return { states: current.sessions, originIds: current.originIds };
}

export function getSessionState(sessionId: string): SessionState {
  return currentStore().sessions[sessionId] ?? {};
}

export function allSessionStates(): Record<string, SessionState> {
  return currentStore().sessions;
}

/* ------------------------------ write queue ------------------------------ */

interface MutationOutcome<T> {
  result: T;
  changed: boolean;
}

interface MutationItem {
  kind: 'mutation';
  apply: (sessions: Record<string, SessionState>) => MutationOutcome<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface SyncItem {
  kind: 'sync';
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface FlushItem {
  kind: 'flush';
  resolve: () => void;
}

type QueueItem = MutationItem | SyncItem | FlushItem;

const queue: QueueItem[] = [];
let draining = false;
let drainScheduled = false;

function scheduleDrain(): void {
  if (draining || drainScheduled) return;
  drainScheduled = true;
  setImmediate(() => {
    drainScheduled = false;
    void drain();
  });
}

function enqueueMutation<T>(apply: (sessions: Record<string, SessionState>) => MutationOutcome<T>): Promise<T> {
  if (!canWritePersistentState()) {
    try {
      assertCanWritePersistentState();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  return new Promise<T>((resolve, reject) => {
    queue.push({
      kind: 'mutation',
      apply: apply as (sessions: Record<string, SessionState>) => MutationOutcome<unknown>,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    scheduleDrain();
  });
}

function enqueueSync(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    queue.push({ kind: 'sync', resolve, reject });
    scheduleDrain();
  });
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const head = queue[0]!;
      if (head.kind === 'mutation') {
        const batch: MutationItem[] = [];
        while (queue.length > 0 && queue[0]!.kind === 'mutation') {
          batch.push(queue.shift() as MutationItem);
        }
        await processBatch(batch);
        continue;
      }
      queue.shift();
      if (head.kind === 'sync') {
        try {
          await syncFromDisk();
          head.resolve();
        } catch (error) {
          head.reject(error);
        }
      } else {
        head.resolve();
      }
    }
  } finally {
    draining = false;
    if (queue.length > 0) scheduleDrain();
  }
}

/**
 * Apply one arrived batch inside the cross-process lock.
 *
 * The disk is re-read under the lock, every mutation in arrival order sees the
 * patches of the ones before it, and the whole batch is written once with an
 * atomic temp+rename. If the write fails nothing is committed: disk, store and
 * version stay at the previous state and every caller gets the error.
 */
async function processBatch(batch: MutationItem[]): Promise<void> {
  const outcomes: Array<{ ok: boolean; value?: unknown; error?: unknown }> = new Array(batch.length);
  try {
    assertCanWritePersistentState();
  } catch (error) {
    for (let index = 0; index < batch.length; index += 1) batch[index]!.reject(error);
    return;
  }
  let commitError: unknown = null;
  try {
    await withFileLock(STATE_FILE, async () => {
      const disk = await readDiskAsync();
      const sessions = cloneSessions(disk.sessions);
      let changed = false;
      for (let index = 0; index < batch.length; index += 1) {
        const item = batch[index]!;
        try {
          const outcome = item.apply(sessions);
          outcomes[index] = { ok: true, value: outcome.result };
          if (outcome.changed) changed = true;
        } catch (error) {
          outcomes[index] = { ok: false, error };
        }
      }
      stats.batches += 1;
      stats.mutations += batch.length;
      if (changed) {
        const state: AppState = { sessions };
        const text = `${JSON.stringify(state, null, 2)}\n`;
        // Async I/O keeps the event loop free while the cross-process lock is
        // held; memory state commits only after the atomic rename succeeded.
        await writeTextAtomicAsync(STATE_FILE, text);
        store = buildStore(sessions);
        lastFileHash = hashText(text);
        stateVersion += 1;
        stats.writes += 1;
        return;
      }
      // No mutation wanted a write. A concurrent external write may still
      // have landed before our lock; reflect it without touching the disk.
      if (disk.valid && disk.hash !== lastFileHash) {
        store = buildStore(sessions);
        lastFileHash = disk.hash;
        stateVersion += 1;
        stats.externalSyncs += 1;
      }
    });
  } catch (error) {
    commitError = error;
  }
  for (let index = 0; index < batch.length; index += 1) {
    const item = batch[index]!;
    if (commitError !== null) {
      item.reject(commitError);
      continue;
    }
    const outcome = outcomes[index];
    if (outcome?.ok) item.resolve(outcome.value);
    else item.reject(outcome?.error ?? new Error('app-state mutation failed'));
  }
}

/* --------------------------- external watcher ---------------------------- */

let watcher: FSWatcher | null = null;
let syncTimer: NodeJS.Timeout | null = null;

function scheduleExternalSync(): void {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void enqueueSync().catch(() => {
      /* a transient read/lock failure keeps the previous committed store */
    });
  }, 20);
  syncTimer.unref?.();
}

function ensureWatcher(): void {
  if (watcher) return;
  try {
    const dir = path.dirname(STATE_FILE);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = path.basename(STATE_FILE);
    const instance = watch(dir, { persistent: false }, (_event, filename) => {
      if (filename && String(filename) !== base) return;
      scheduleExternalSync();
    });
    instance.unref?.();
    instance.on('error', () => {
      if (watcher === instance) watcher = null;
      try {
        instance.close();
      } catch {
        /* ignore */
      }
    });
    watcher = instance;
  } catch {
    watcher = null;
  }
}

/**
 * Serialized external-change processing: enters the same queue as local writes,
 * takes the same file lock, reads the complete atomic file and compares its
 * content identity with the last write/observation. Our own write echo is
 * ignored; a newer external state replaces the store; a stale event that
 * arrives after a newer write reads the newer file and cannot roll it back.
 */
async function syncFromDisk(): Promise<void> {
  assertCanWritePersistentState();
  await withFileLock(STATE_FILE, async () => {
    const disk = await readDiskAsync();
    if (!disk.valid) return;
    if (disk.missing) {
      if (lastFileHash !== null) {
        store = buildStore({});
        lastFileHash = null;
        stateVersion += 1;
        stats.externalSyncs += 1;
      }
      return;
    }
    if (disk.hash === lastFileHash) {
      stats.echoesIgnored += 1;
      return;
    }
    store = buildStore(disk.sessions);
    lastFileHash = disk.hash;
    stateVersion += 1;
    stats.externalSyncs += 1;
  });
}

/* ------------------------------- mutations ------------------------------- */

async function update(
  sessionId: string,
  patch: Partial<SessionState>,
  stillWanted?: () => boolean,
  noopIf?: (current: SessionState) => boolean,
): Promise<SessionState> {
  return enqueueMutation<SessionState>((sessions) => {
    // A queued write can be overtaken while it waits for the lock. Writing
    // its stale value then would silently revert the newer one, so the
    // caller decides inside the same critical section whether it still wants
    // this write.
    if (stillWanted && !stillWanted()) {
      return { result: { ...(sessions[sessionId] ?? {}) }, changed: false };
    }
    const existing = sessions[sessionId];
    const current = existing ?? {};
    if (existing && noopIf?.(current)) {
      return { result: { ...current }, changed: false };
    }
    const next: SessionState = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (patch.pinnedAt === undefined && 'pinnedAt' in patch) delete next.pinnedAt;
    if (patch.archivedAt === undefined && 'archivedAt' in patch) delete next.archivedAt;
    if (patch.unreadAt === undefined && 'unreadAt' in patch) delete next.unreadAt;
    if (patch.unreadContentOrder === undefined && 'unreadContentOrder' in patch) delete next.unreadContentOrder;
    if (patch.unreadTurnId === undefined && 'unreadTurnId' in patch) delete next.unreadTurnId;
    if (patch.unreadEpoch === undefined && 'unreadEpoch' in patch) delete next.unreadEpoch;
    if (patch.unreadPending === undefined && 'unreadPending' in patch) delete next.unreadPending;
    if (patch.waitingAck === undefined && 'waitingAck' in patch) delete next.waitingAck;
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

export async function setPinned(sessionId: string, pinned: boolean): Promise<SessionState> {
  return update(
    sessionId,
    { pinnedAt: pinned ? new Date().toISOString() : undefined },
    undefined,
    pinned ? undefined : (current) => !current.pinnedAt,
  );
}

export async function setArchived(sessionId: string, archived: boolean): Promise<SessionState> {
  return update(
    sessionId,
    {
      archivedAt: archived ? new Date().toISOString() : undefined,
      // An archived conversation is out of the sidebar; a badge for it would
      // come back the moment it is restored. Archive clears the mark and any
      // pending exposure terminal.
      ...(archived
        ? {
            unreadAt: undefined,
            unreadContentOrder: undefined,
            unreadTurnId: undefined,
            unreadEpoch: undefined,
            unreadPending: undefined,
            waitingAck: undefined,
          }
        : {}),
    },
    undefined,
    archived ? undefined : (current) => !current.archivedAt,
  );
}

export async function setUnread(
  sessionId: string,
  unread: boolean,
  options: {
    at?: string;
    contentOrder?: ContentOrder;
    turnId?: string | null;
    unreadEpoch?: string;
  } = {},
): Promise<SessionState> {
  if (unread) {
    const at = options.at ?? new Date().toISOString();
    return update(
      sessionId,
      {
        unreadAt: at,
        unreadContentOrder: options.contentOrder,
        unreadTurnId: options.turnId ?? undefined,
        unreadEpoch: options.unreadEpoch ?? options.contentOrder?.epoch,
        unreadPending: undefined,
      },
      undefined,
      (current) =>
        current.unreadAt === at &&
        !current.unreadPending &&
        ((options.contentOrder === undefined && !current.unreadContentOrder) ||
          (options.contentOrder !== undefined &&
            current.unreadContentOrder?.epoch === options.contentOrder.epoch &&
            current.unreadContentOrder?.ms === options.contentOrder.ms &&
            current.unreadContentOrder?.seq === options.contentOrder.seq)),
    );
  }
  return update(
    sessionId,
    {
      unreadAt: undefined,
      unreadContentOrder: undefined,
      unreadTurnId: undefined,
      unreadEpoch: undefined,
      unreadPending: undefined,
    },
    undefined,
    (current) =>
      !current.unreadAt &&
      !current.unreadContentOrder &&
      current.unreadTurnId === undefined &&
      !current.unreadEpoch &&
      !current.unreadPending &&
      !('unreadTurnId' in current),
  );
}

/** Register or replace the single pending terminal for a session. */
export async function markUnreadPending(
  sessionId: string,
  input: { targetContentOrder: ContentOrder; targetTurnId?: string; epoch?: string; createdAt?: string },
): Promise<SessionState> {
  const pending = {
    epoch: input.epoch ?? randomUUID(),
    ...(input.targetTurnId ? { targetTurnId: input.targetTurnId } : {}),
    targetContentOrder: input.targetContentOrder,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  return update(sessionId, { unreadPending: pending });
}

/** CAS a pending terminal into the exposed unread state. */
export async function settleUnreadPending(
  sessionId: string,
  match: { epoch: string; targetTurnId?: string | null },
  result: { at?: string; contentOrder: ContentOrder; turnId?: string | null },
): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    const pending = entry?.unreadPending;
    if (!entry || !pending) return { result: false, changed: false };
    if (pending.epoch !== match.epoch) return { result: false, changed: false };
    const expectedTurn = match.targetTurnId ?? undefined;
    if ((pending.targetTurnId ?? undefined) !== expectedTurn) return { result: false, changed: false };
    const at = result.at ?? new Date().toISOString();
    const turnId = pending.targetTurnId ?? result.turnId ?? null;
    delete entry.unreadPending;
    entry.unreadAt = at;
    entry.unreadContentOrder = result.contentOrder;
    entry.unreadEpoch = result.contentOrder.epoch;
    if (turnId) entry.unreadTurnId = turnId;
    else delete entry.unreadTurnId;
    entry.updatedAt = at;
    return { result: true, changed: true };
  });
}

/** Cancel a pending terminal (optionally only a specific epoch/turn target). */
export async function cancelUnreadPending(
  sessionId: string,
  match?: { epoch?: string; targetTurnId?: string | null },
): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    const pending = entry?.unreadPending;
    if (!entry || !pending) return { result: false, changed: false };
    if (match?.epoch !== undefined && pending.epoch !== match.epoch) return { result: false, changed: false };
    if (match && match.targetTurnId !== undefined) {
      if ((pending.targetTurnId ?? undefined) !== (match.targetTurnId ?? undefined)) {
        return { result: false, changed: false };
      }
    }
    delete entry.unreadPending;
    entry.updatedAt = new Date().toISOString();
    return { result: true, changed: true };
  });
}

/**
 * Fill an unknown target turn id once a later parse knows the active turn.
 * Only the still-open pending with no target may be filled: a replaced
 * pending epoch or an already resolved turn target is never overwritten.
 */
export async function backfillUnreadPendingTurn(sessionId: string, epoch: string, turnId: string): Promise<boolean> {
  if (!turnId) return false;
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    const pending = entry?.unreadPending;
    if (!entry || !pending || pending.epoch !== epoch || pending.targetTurnId) {
      return { result: false, changed: false };
    }
    pending.targetTurnId = turnId;
    entry.updatedAt = new Date().toISOString();
    return { result: true, changed: true };
  });
}

/** Rewind proved the exposed unread target removed; clear the whole mark. */
export async function clearRewoundUnread(sessionId: string): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    if (!entry) return { result: false, changed: false };
    const had =
      entry.unreadAt !== undefined ||
      entry.unreadContentOrder !== undefined ||
      entry.unreadTurnId !== undefined ||
      entry.unreadEpoch !== undefined ||
      entry.unreadPending !== undefined;
    if (!had) return { result: false, changed: false };
    delete entry.unreadAt;
    delete entry.unreadContentOrder;
    delete entry.unreadTurnId;
    delete entry.unreadEpoch;
    delete entry.unreadPending;
    entry.updatedAt = new Date().toISOString();
    return { result: true, changed: true };
  });
}

/** Refresh an exposed unread's order after startup reconciliation. */
export async function refreshUnreadOrder(
  sessionId: string,
  contentOrder: ContentOrder,
  turnId?: string | null,
): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    if (!entry?.unreadAt) return { result: false, changed: false };
    const sameOrder =
      entry.unreadContentOrder !== undefined &&
      entry.unreadContentOrder.epoch === contentOrder.epoch &&
      entry.unreadContentOrder.ms === contentOrder.ms &&
      entry.unreadContentOrder.seq === contentOrder.seq;
    const nextTurn = turnId === undefined ? entry.unreadTurnId : (turnId ?? undefined);
    if (sameOrder && entry.unreadEpoch === contentOrder.epoch && nextTurn === entry.unreadTurnId) {
      return { result: false, changed: false };
    }
    entry.unreadContentOrder = contentOrder;
    entry.unreadEpoch = contentOrder.epoch;
    if (nextTurn) entry.unreadTurnId = nextTurn;
    else delete entry.unreadTurnId;
    entry.updatedAt = new Date().toISOString();
    return { result: true, changed: true };
  });
}

/**
 * Remember that a visible window has shown this waiting episode. Passing
 * `null` clears the acknowledgement, which makes an episode the user is still
 * looking at reminder-worthy again.
 */
export async function setWaitingAck(sessionId: string, episode: string | null): Promise<SessionState> {
  return update(
    sessionId,
    { waitingAck: episode ?? undefined },
    undefined,
    (current) => current.waitingAck === (episode ?? undefined),
  );
}

/**
 * Clear only the mark the caller saw. An acknowledgement can be in flight
 * while a newer turn lands; clearing unconditionally would drop that turn.
 * Returns whether the stored mark was the expected one.
 */
export async function clearUnreadIfMatches(sessionId: string, at: string, pendingEpoch?: string): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const entry = sessions[sessionId];
    if (!entry) return { result: false, changed: false };
    if (pendingEpoch && entry.unreadPending?.epoch === pendingEpoch) {
      delete entry.unreadPending;
      entry.updatedAt = new Date().toISOString();
      return { result: true, changed: true };
    }
    if (!entry.unreadAt || entry.unreadAt !== at) return { result: false, changed: false };
    delete entry.unreadAt;
    delete entry.unreadContentOrder;
    delete entry.unreadTurnId;
    delete entry.unreadEpoch;
    delete entry.unreadPending;
    entry.updatedAt = new Date().toISOString();
    return { result: true, changed: true };
  });
}

/** Clear many marks in one read/write; removing a project touches every row. */
export async function clearUnreadForSessions(sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await enqueueMutation<void>((sessions) => {
    let changed = false;
    for (const sessionId of sessionIds) {
      const entry = sessions[sessionId];
      if (
        !entry ||
        (entry.unreadAt === undefined &&
          entry.unreadContentOrder === undefined &&
          entry.unreadTurnId === undefined &&
          entry.unreadEpoch === undefined &&
          entry.unreadPending === undefined)
      ) {
        continue;
      }
      delete entry.unreadAt;
      delete entry.unreadContentOrder;
      delete entry.unreadTurnId;
      delete entry.unreadEpoch;
      delete entry.unreadPending;
      entry.updatedAt = new Date().toISOString();
      changed = true;
    }
    return { result: undefined, changed };
  });
}

/** Clear waiting acknowledgements for conversations that left the sidebar. */
export async function clearWaitingAckForSessions(sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await enqueueMutation<void>((sessions) => {
    let changed = false;
    for (const sessionId of sessionIds) {
      const entry = sessions[sessionId];
      if (!entry?.waitingAck) continue;
      delete entry.waitingAck;
      entry.updatedAt = new Date().toISOString();
      changed = true;
    }
    return { result: undefined, changed };
  });
}

export async function setSessionModel(sessionId: string, model: string | null): Promise<SessionState> {
  return update(sessionId, { model }, undefined, (current) => (current.model ?? null) === model);
}

export async function setSessionEffort(sessionId: string, preferredEffort: string | null): Promise<SessionState> {
  return update(sessionId, { preferredEffort }, undefined, (current) => current.preferredEffort === preferredEffort);
}

export async function setSessionFastMode(sessionId: string, preferredFastMode: boolean | null): Promise<SessionState> {
  return update(
    sessionId,
    { preferredFastMode },
    undefined,
    (current) => current.preferredFastMode === preferredFastMode,
  );
}

export async function setSessionUltracode(
  sessionId: string,
  preferredUltracode: boolean | null,
): Promise<SessionState> {
  return update(
    sessionId,
    { preferredUltracode },
    undefined,
    (current) => current.preferredUltracode === preferredUltracode,
  );
}

/**
 * Fix the session's backend the first time Hermit runs it. A session keeps
 * this answer for life: its transcript format, resume id and permission model
 * belong to the runtime that wrote them.
 */
export async function setSessionBackend(sessionId: string, backend: AgentBackend): Promise<SessionState> {
  return update(sessionId, { backend });
}

/**
 * Point an existing Hermit origin record at the project a native move put the
 * session in. Records without a `projectPath` (or sessions Hermit never recorded)
 * are left untouched; ownership for them comes from the transcript.
 */
export async function setSessionProjectPath(sessionId: string, projectPath: string): Promise<SessionState> {
  return enqueueMutation<SessionState>((sessions) => {
    const current = sessions[sessionId];
    if (!current || current.projectPath === undefined || current.projectPath === projectPath) {
      return { result: { ...(current ?? {}) }, changed: false };
    }
    const next: SessionState = {
      ...current,
      projectPath,
      updatedAt: new Date().toISOString(),
    };
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

/**
 * Remember a session Hermit's own run adopted. Written as soon as the runtime
 * names the id, before the transcript has anything the read model lists, so the
 * sidebar, detail and resume paths can find the session. The stored seed is
 * already the one-line title, never the raw prompt. The first title and start
 * time win; a later adoption of the same id only fills gaps, unless the
 * session is being restarted fresh under the same id (`replaceTitle`).
 */
export async function recordSessionOrigin(
  sessionId: string,
  input: {
    backend: AgentBackend;
    projectPath: string;
    titleSeed: string;
    startedAt: string;
    runId: string;
    replaceTitle?: boolean;
  },
): Promise<SessionState> {
  const titleSeed = summarizeSessionTitle(input.titleSeed);
  return enqueueMutation<SessionState>((sessions) => {
    const current = sessions[sessionId] ?? {};
    const next: SessionState = {
      ...current,
      origin: 'run',
      originRunId: input.replaceTitle ? input.runId : current.originRunId || input.runId,
      backend: input.backend,
      projectPath: input.projectPath,
      titleSeed: input.replaceTitle ? titleSeed : current.titleSeed || titleSeed,
      createdAt: input.replaceTitle ? input.startedAt : (current.createdAt ?? input.startedAt),
      updatedAt: new Date().toISOString(),
    };
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

/**
 * Drop the origin fields of a session Hermit's run no longer owns (it moved to
 * another id after `/clear` / a reset, or an empty record is being discarded).
 * Other Hermit state (backend, pin, archive, model, mode, unread) belongs to
 * the session id and stays; if nothing but `updatedAt` was left, the entry is
 * removed.
 */
export async function clearSessionOrigin(sessionId: string): Promise<boolean> {
  return enqueueMutation<boolean>((sessions) => {
    const current = sessions[sessionId];
    if (!current || current.origin !== 'run') return { result: false, changed: false };
    delete current.origin;
    delete current.originRunId;
    delete current.projectPath;
    delete current.titleSeed;
    delete current.createdAt;
    if (Object.keys(current).every((key) => key === 'updatedAt')) {
      delete sessions[sessionId];
    } else {
      current.updatedAt = new Date().toISOString();
    }
    return { result: true, changed: true };
  });
}

/**
 * Persist the session's current mode as one atomic value. `planBaseMode` is
 * null outside plan; storing it here (rather than deriving it from the
 * transcript later) keeps a runtime switch or an approval target intact across
 * refresh and restart.
 */
export async function setSessionModeState(
  sessionId: string,
  value: {
    permissionMode: PermissionMode;
    planBaseMode: PermissionMode | null;
    bypassAvailable: boolean;
  },
  stillWanted?: () => boolean,
): Promise<SessionState> {
  return update(
    sessionId,
    {
      permissionMode: value.permissionMode,
      planBaseMode: value.planBaseMode,
      bypassAvailable: value.bypassAvailable,
    },
    stillWanted,
  );
}

export async function setSessionAppliedEffort(sessionId: string, effort: string | null): Promise<SessionState> {
  return update(sessionId, { effort });
}

export async function setSessionAppliedFastMode(sessionId: string, fastMode: boolean): Promise<SessionState> {
  return update(sessionId, { fastMode });
}

export async function setSessionAppliedUltracode(sessionId: string, ultracode: boolean): Promise<SessionState> {
  return update(sessionId, { ultracode });
}

export async function setSessionContext(sessionId: string, context: ContextUsage | null): Promise<SessionState> {
  const now = new Date().toISOString();
  return update(sessionId, {
    context: context
      ? {
          ...context,
          source: context.source ?? 'sdk',
          contextAt: context.contextAt ?? now,
        }
      : null,
  });
}

/**
 * Apply a Runner-authoritative runtime snapshot by `(generation, version)`.
 * Older or duplicate events are ignored; the fields and the version pair are
 * written in the same atomic state.json mutation.
 */
export async function applyRuntimeState(
  sessionId: string,
  input: {
    generation: number;
    version: number;
    mode: { permissionMode: string; planBaseMode: string | null; bypassAvailable: boolean } | null;
    context: ContextUsage | null;
    appliedEffort: string | null;
    appliedFastMode?: boolean | null;
    appliedUltracode?: boolean | null;
  },
): Promise<SessionState> {
  return enqueueMutation<SessionState>((sessions) => {
    const current = sessions[sessionId] ?? {};
    const stored = current.runtimeStateVersion;
    if (
      stored &&
      (stored.generation > input.generation ||
        (stored.generation === input.generation && stored.version >= input.version))
    ) {
      return { result: { ...current }, changed: false };
    }
    const now = new Date().toISOString();
    const next: SessionState = {
      ...current,
      runtimeStateVersion: { generation: input.generation, version: input.version },
      updatedAt: now,
    };
    if (input.mode && isPermissionMode(input.mode.permissionMode)) {
      next.permissionMode = input.mode.permissionMode;
      next.planBaseMode = isPermissionMode(input.mode.planBaseMode) ? input.mode.planBaseMode : null;
      next.bypassAvailable = input.mode.bypassAvailable === true;
    }
    next.context = input.context
      ? {
          ...input.context,
          source: input.context.source ?? 'sdk',
          contextAt: input.context.contextAt ?? now,
        }
      : null;
    next.effort = input.appliedEffort;
    if (typeof input.appliedFastMode === 'boolean') next.fastMode = input.appliedFastMode;
    if (typeof input.appliedUltracode === 'boolean') next.ultracode = input.appliedUltracode;
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

/**
 * Preferred effort always applies; an applied effort is only accepted when it
 * carries a `(generation, version)` at least as new as the stored runtime
 * snapshot. The version pair itself is not advanced here so a following
 * `session.runtimeState.changed` at the same version still applies.
 */
export async function applySessionEffort(
  sessionId: string,
  input: {
    preferredEffort?: string | null;
    effort?: string | null;
    generation?: number;
    version?: number;
  },
): Promise<SessionState> {
  return enqueueMutation<SessionState>((sessions) => {
    const current = sessions[sessionId] ?? {};
    const next: SessionState = { ...current };
    let changed = false;
    if (input.preferredEffort !== undefined && next.preferredEffort !== input.preferredEffort) {
      next.preferredEffort = input.preferredEffort;
      changed = true;
    }
    if (
      input.effort !== undefined &&
      input.generation !== undefined &&
      input.version !== undefined &&
      (!current.runtimeStateVersion ||
        current.runtimeStateVersion.generation < input.generation ||
        (current.runtimeStateVersion.generation === input.generation &&
          current.runtimeStateVersion.version < input.version))
    ) {
      if (next.effort !== input.effort) {
        next.effort = input.effort;
        changed = true;
      }
    }
    if (!changed) return { result: { ...current }, changed: false };
    next.updatedAt = new Date().toISOString();
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

export async function applySessionOptions(
  sessionId: string,
  input: {
    preferredFastMode?: boolean | null;
    fastMode?: boolean;
    preferredUltracode?: boolean | null;
    ultracode?: boolean;
    generation?: number;
    version?: number;
  },
): Promise<SessionState> {
  return enqueueMutation<SessionState>((sessions) => {
    const current = sessions[sessionId] ?? {};
    const next: SessionState = { ...current };
    let changed = false;
    if (input.preferredFastMode !== undefined && next.preferredFastMode !== input.preferredFastMode) {
      next.preferredFastMode = input.preferredFastMode;
      changed = true;
    }
    if (input.preferredUltracode !== undefined && next.preferredUltracode !== input.preferredUltracode) {
      next.preferredUltracode = input.preferredUltracode;
      changed = true;
    }
    const acceptApplied =
      input.generation !== undefined &&
      input.version !== undefined &&
      (!current.runtimeStateVersion ||
        current.runtimeStateVersion.generation < input.generation ||
        (current.runtimeStateVersion.generation === input.generation &&
          current.runtimeStateVersion.version < input.version));
    if (acceptApplied) {
      if (typeof input.fastMode === 'boolean' && next.fastMode !== input.fastMode) {
        next.fastMode = input.fastMode;
        changed = true;
      }
      if (typeof input.ultracode === 'boolean' && next.ultracode !== input.ultracode) {
        next.ultracode = input.ultracode;
        changed = true;
      }
    }
    if (!changed) return { result: { ...current }, changed: false };
    next.updatedAt = new Date().toISOString();
    sessions[sessionId] = next;
    return { result: next, changed: true };
  });
}

export async function deleteSessionState(sessionId: string): Promise<void> {
  await enqueueMutation<void>((sessions) => {
    if (!sessions[sessionId]) return { result: undefined, changed: false };
    delete sessions[sessionId];
    return { result: undefined, changed: true };
  });
}

/* ------------------------------- test hooks ------------------------------ */

/** Drop the committed store after a test removes `state.json` directly. */
export function __resetAppStateForTests(): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  store = null;
  lastFileHash = null;
  initializeAppState();
}

/** Wait until every queued mutation/sync before this call has settled. */
export function __flushStateQueueForTests(): Promise<void> {
  return new Promise<void>((resolve) => {
    queue.push({ kind: 'flush', resolve });
    scheduleDrain();
  });
}

/** Deterministically process one external-change pass through the serial queue. */
export function __syncExternalStateForTests(): Promise<void> {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  return enqueueSync();
}
