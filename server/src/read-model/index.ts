import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { IndexStatus } from '@hermit/protocol';
import { CONFIG_FILE } from '../config.js';
import {
  anyRootReadable,
  backendOfSession,
  findTranscriptFile,
  readModelProfileFor,
  scanTranscripts,
  type ScannedTranscript,
} from '../agent/registry.js';
import { clearWorktreeCache } from '../claude/worktree-root.js';
import { indexInPool, poolSize, poolDisabled } from '../costs/worker-pool.js';
import { buildPersisted, loadPersisted, savePersisted } from './persist.js';
import { forgetAppendCursor, noteParsedSize } from './freshness.js';
import { getSnapshot, knownProjectPaths, replaceSnapshot, resetSnapshot, type ReadModelSession } from './model.js';

/**
 * Lifecycle of the read model.
 *
 * Cold start loads the persisted projection (so the list is usable at once),
 * then walks the transcripts in the background: Pass 1 produces every
 * summary, Pass 2 adds search text for the projects the config makes visible.
 * Incremental writes arrive through `notifySessionsChanged`; a 60s reconcile
 * covers watcher events that were missed. Nothing here parses a transcript on
 * the main thread — a worker failure backs off instead.
 */

const PASS1_BATCH_BROADCAST_MS = 300;
const DIRTY_DEBOUNCE_MS = 200;
const RECONCILE_MS = 60_000;
const PERSIST_DEBOUNCE_MS = 8_000;
const MAX_RETRY_ATTEMPTS = 6;
/** First backoff step; the test hook lowers it to exercise real timers. */
let retryBaseMs = 500;

let started = false;
let ready = false;
let building = false;
let textBuilding = false;
let indexed = 0;
let total = 0;
let textIndexed = 0;
let textTotal = 0;
let degraded = false;
let builtAt: string | null = null;
let epoch = 0;

/** Ids waiting for an incremental parse, with the path when the event had one. */
const dirty = new Map<string, string | undefined>();
/** Command-only transcripts; keyed by `mtime:size` so a changed file retries. */
const ignored = new Map<string, string>();
/** Visible sessions that still need search text. */
const pendingText = new Set<string>();
/** Ids whose summary actually changed, for the next broadcast. */
const changedIds = new Set<string>();
const retries = new Map<string, { attempts: number; timer: NodeJS.Timeout | null }>();
/** Files that exhausted their retries, keyed by the bytes that failed. */
const abandoned = new Map<string, string>();

let notifySessions: (ids: string[]) => void = () => {};
let dirtyTimer: NodeJS.Timeout | null = null;
let broadcastTimer: NodeJS.Timeout | null = null;
let persistTimer: NodeJS.Timeout | null = null;
let reconcileTimer: NodeJS.Timeout | null = null;
let persistDirty = false;
let pass1Promise: Promise<void> | null = null;
let textPassPromise: Promise<void> | null = null;
let configWatcher: FSWatcher | null = null;
let configTimer: NodeJS.Timeout | null = null;

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function fileKey(mtimeMs: number, size: number): string {
  return `${mtimeMs}:${size}`;
}

/** Whether a session file belongs to a project directory we could not list. */
function inUnreadableDir(file: string | undefined, dirs: Set<string>): boolean {
  if (!file) return false;
  for (const dir of dirs) {
    if (file === dir || file.startsWith(dir + path.sep)) return true;
  }
  return false;
}

type UnreadableDirsSource = () => Set<string> | null;

/** One scan per failure batch; `null` means every backend root is unreadable. */
function makeUnreadableDirsSource(): UnreadableDirsSource {
  let value: Set<string> | null | undefined;
  return () => {
    if (value === undefined) {
      const scan = scanTranscripts();
      value = scan.readable ? scan.unreadableDirs : null;
    }
    return value;
  };
}

/**
 * A stat/read failure may mean the file was deleted, or that the projects root
 * (or one project directory) is temporarily unreadable. Only the former may
 * remove a session.
 */
function canRemoveMissing(file: string, source?: UnreadableDirsSource): boolean {
  const dirs = source ? source() : scanTranscripts().unreadableDirs;
  return dirs !== null && !inUnreadableDir(file, dirs);
}

function summarySignature(session: ReadModelSession | undefined): string {
  if (!session) return '';
  const summary = session.summary;
  return [
    summary.title,
    summary.projectPath,
    summary.createdAt ?? '',
    summary.updatedAt,
    summary.messageCount,
    summary.model ?? '',
    summary.permissionMode ?? '',
    summary.costUsd ?? '',
    summary.size,
    summary.preview ?? '',
    summary.goal?.condition ?? '',
    summary.context?.usedTokens ?? '',
    summary.context?.maxTokens ?? '',
    // The live step and the turn marker are broadcast fields: without them in
    // the signature a turn stepping from one tool to the next (same message
    // count, same timestamps) would never reach a client.
    summary.activity ? JSON.stringify(summary.activity) : '',
    summary.turnEnded === true ? 'ended' : '',
  ].join('|');
}

/* -------------------------------- status --------------------------------- */

export function readModelStatus(): IndexStatus {
  return {
    ready,
    building,
    textBuilding,
    indexed,
    total,
    textIndexed,
    textTotal,
    pending: dirty.size + retries.size + pendingText.size,
    degraded: degraded || poolDisabled(),
    builtAt,
  };
}

/**
 * The same metadata on list responses, so a client can tell a partial list
 * from the final one without racing `/api/index/status`.
 */
export function indexHeader(): string {
  const phase = building ? 'summary' : textBuilding ? 'text' : 'idle';
  return `epoch=${epoch};building=${building ? 1 : 0};phase=${phase};ready=${ready ? 1 : 0}`;
}

/* ------------------------------- broadcast ------------------------------- */

function flushBroadcast(): void {
  if (broadcastTimer) {
    clearTimeout(broadcastTimer);
    broadcastTimer = null;
  }
  const ids = [...changedIds];
  changedIds.clear();
  epoch += 1;
  notifySessions(ids);
}

function scheduleBroadcast(immediate = false): void {
  if (immediate) {
    flushBroadcast();
    return;
  }
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    flushBroadcast();
  }, PASS1_BATCH_BROADCAST_MS);
  broadcastTimer.unref?.();
}

/* ------------------------------ persistence ------------------------------ */

function schedulePersist(): void {
  if (!persistDirty || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistNow();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

async function persistNow(): Promise<void> {
  if (!persistDirty) return;
  // A build in progress would persist a half projection; wait for it.
  if (building || textBuilding) {
    schedulePersist();
    return;
  }
  persistDirty = false;
  const payload = buildPersisted(getSnapshot());
  const ok = await savePersisted(payload);
  if (ok) builtAt = payload.builtAt;
  else {
    // A transient disk failure must not wait for the next unrelated change.
    persistDirty = true;
    schedulePersist();
  }
}

/* -------------------------------- helpers -------------------------------- */

function removeSession(id: string): boolean {
  pendingText.delete(id);
  abandoned.delete(id);
  forgetAppendCursor(id);
  // A retry can exist without a snapshot row (the first parse never
  // succeeded); remove it before the row check or it stays in `pending`.
  const retry = retries.get(id);
  if (retry) {
    if (retry.timer) clearTimeout(retry.timer);
    retries.delete(id);
  }
  const existing = getSnapshot().sessions.get(id);
  if (!existing) return false;
  getSnapshot().sessions.delete(id);
  changedIds.add(id);
  persistDirty = true;
  return true;
}

function clearRetry(id: string): void {
  const retry = retries.get(id);
  if (!retry) return;
  if (retry.timer) clearTimeout(retry.timer);
  retries.delete(id);
}

function scheduleRetry(id: string, file: string, key: string): void {
  pendingText.delete(id);
  const previous = retries.get(id);
  // A second failure for the same id replaces its pending timer instead of
  // stacking one; otherwise an old timer can requeue an abandoned file.
  if (previous?.timer) clearTimeout(previous.timer);
  // The timer callback keeps the attempt count, so a file that keeps failing
  // actually backs off and reaches the cap instead of restarting at 1.
  const attempts = (previous?.attempts ?? 0) + 1;
  if (attempts > MAX_RETRY_ATTEMPTS) {
    // Give up on these exact bytes; reconcile must not requeue them every
    // minute. A changed key (new mtime/size) clears this.
    retries.delete(id);
    abandoned.set(id, key);
    degraded = true;
    return;
  }
  const timer = setTimeout(
    () => {
      retries.set(id, { attempts, timer: null });
      dirty.set(id, file);
      scheduleDirtyFlush(0);
    },
    Math.min(30_000, retryBaseMs * 2 ** (attempts - 1)),
  );
  timer.unref?.();
  retries.set(id, { attempts, timer });
  degraded = true;
}

/**
 * Drop text requests that are already satisfied or no longer eligible. A dirty
 * flush can set `units` while an id is still queued here; without this, a text
 * pass that finds no work would be restarted forever by `refreshVisibility`.
 */
function prunePendingText(): void {
  for (const id of pendingText) {
    const session = getSnapshot().sessions.get(id);
    if (!session || session.units || session.summary.messageCount <= 0 || !session.substantive || abandoned.has(id)) {
      pendingText.delete(id);
    }
  }
}

/** Projects whose text should be collected, from the current config. */
function scanVisiblePaths(): Set<string> {
  return knownProjectPaths();
}

/**
 * Drop text for projects the config no longer shows and remember which visible
 * sessions still need it. Called after every batch and after a config change.
 */
function refreshVisibility(): boolean {
  const visible = knownProjectPaths();
  const rootReadable = anyRootReadable();
  let changed = false;
  for (const [id, session] of getSnapshot().sessions) {
    if (session.units && !visible.has(session.summary.projectPath)) {
      session.units = undefined;
      pendingText.delete(id);
      changed = true;
      persistDirty = true;
    }
    if (
      rootReadable &&
      !session.units &&
      session.summary.messageCount > 0 &&
      session.substantive &&
      visible.has(session.summary.projectPath) &&
      !retries.has(id) &&
      // Abandoned bytes cannot succeed without a new file version; queueing
      // them again would restart an empty text pass forever. Compare by id,
      // not snapshot key: the failed bytes may be newer than the last
      // successful parse.
      !abandoned.has(id) &&
      // A file under an unreadable project directory cannot be read now;
      // reconcile re-queues it once the directory is readable again.
      existsSync(session.file)
    ) {
      pendingText.add(id);
    }
  }
  prunePendingText();
  if (rootReadable && ready && !building && pendingText.size > 0) {
    void startTextPass();
  }
  if (changed) schedulePersist();
  return changed;
}

/* ------------------------------- indexing -------------------------------- */

async function indexFile(
  entry: ScannedTranscript,
  collectText: boolean,
  unreadable?: UnreadableDirsSource,
): Promise<boolean> {
  const key = fileKey(entry.mtimeMs, entry.size);
  // The watcher starts judging appends from the bytes this scan saw, whether
  // or not this attempt parses them; a failed parse is retried in full anyway.
  noteParsedSize(entry.id, entry.file, entry.size);
  // The same bytes already failed six times; a reconcile must not retry them.
  if (abandoned.get(entry.id) === key) return false;
  const existing = getSnapshot().sessions.get(entry.id);
  if (existing?.key !== key) abandoned.delete(entry.id);
  if (existing && existing.key === key) {
    // Same bytes, different directory: keep the snapshot's pointer current so
    // detail reads do not keep hitting the old path.
    if (existing.file !== entry.file) {
      existing.file = entry.file;
      persistDirty = true;
    }
    // Unchanged: only a missing text body can still need work.
    if (!collectText || existing.units) return false;
  }
  if (ignored.get(entry.id) === key) return false;

  let result;
  try {
    result = await indexInPool({
      file: entry.file,
      sessionId: entry.id,
      collectText,
      profile: readModelProfileFor(entry.backend),
    });
  } catch {
    if (!existsSync(entry.file) && canRemoveMissing(entry.file, unreadable)) {
      const removed = removeSession(entry.id);
      ignored.delete(entry.id);
      return removed;
    }
    scheduleRetry(entry.id, entry.file, key);
    return false;
  }
  if (!result) {
    scheduleRetry(entry.id, entry.file, key);
    return false;
  }
  clearRetry(entry.id);
  degraded = false;

  if (result.subagent) {
    // A child thread is not a conversation of its own; its parent's subagent
    // provider serves it. Remember the bytes so reconcile does not re-parse
    // it until the file changes.
    ignored.set(entry.id, key);
    return removeSession(entry.id);
  }

  if (result.summary.messageCount === 0 || !result.substantive) {
    // Command-only transcripts are not conversations; remember the key so a
    // reconcile does not re-parse them until the file changes.
    ignored.set(entry.id, key);
    return removeSession(entry.id);
  }

  ignored.delete(entry.id);
  const previous = getSnapshot().sessions.get(entry.id);
  const units = result.units ?? (previous?.key === key ? previous.units : undefined);
  const next: ReadModelSession = {
    id: entry.id,
    backend: entry.backend,
    file: entry.file,
    key,
    summary: result.summary,
    substantive: result.substantive,
    ...(units ? { units } : {}),
  };
  getSnapshot().sessions.set(entry.id, next);
  getSnapshot().discoveredPaths.add(result.summary.projectPath);
  if (units) pendingText.delete(entry.id);
  persistDirty = true;
  const changed = !previous || previous.key !== key || summarySignature(previous) !== summarySignature(next);
  if (changed) changedIds.add(entry.id);
  return changed;
}

function scheduleDirtyFlush(delay = DIRTY_DEBOUNCE_MS): void {
  if (dirtyTimer) clearTimeout(dirtyTimer);
  dirtyTimer = setTimeout(() => {
    dirtyTimer = null;
    void flushDirty();
  }, delay);
  dirtyTimer.unref?.();
}

async function flushDirty(): Promise<void> {
  if (dirty.size === 0) {
    // Reconcile can change the snapshot without queueing a parse; do not drop
    // its broadcast or persistence just because there is no dirty file.
    if (changedIds.size > 0) scheduleBroadcast();
    if (persistDirty) schedulePersist();
    return;
  }
  const entries = [...dirty];
  dirty.clear();
  const visible = scanVisiblePaths();
  const unreadable = makeUnreadableDirsSource();
  let next = 0;
  const workers = Math.max(1, poolSize());
  const work = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= entries.length) return;
      const [id, hinted] = entries[index]!;
      const file = hinted ?? getSnapshot().sessions.get(id)?.file ?? findTranscriptFile(id) ?? null;
      if (!file) {
        removeSession(id);
        continue;
      }
      let stat;
      try {
        stat = statSync(file);
      } catch {
        if (canRemoveMissing(file, unreadable)) removeSession(id);
        continue;
      }
      const existing = getSnapshot().sessions.get(id);
      // An unknown file's project is only known after the summary parse. Do
      // not collect text for a project the config may hide; refreshVisibility
      // queues it for Pass 2 if it turns out visible.
      const collectText = existing ? visible.has(existing.summary.projectPath) || existing.units !== undefined : false;
      const backend = existing?.backend ?? backendOfSession(id);
      if (!backend) {
        removeSession(id);
        continue;
      }
      await indexFile({ file, id, mtimeMs: stat.mtimeMs, size: stat.size, backend }, collectText, unreadable);
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  refreshVisibility();
  if (changedIds.size > 0) scheduleBroadcast();
  schedulePersist();
}

/* ------------------------------- text pass ------------------------------- */

function textTargets(): { id: string; file: string }[] {
  const targets: { id: string; file: string }[] = [];
  for (const [id, session] of getSnapshot().sessions) {
    if (session.units) continue;
    if (session.summary.messageCount <= 0 || !session.substantive) continue;
    if (!pendingText.has(id)) continue;
    targets.push({ id, file: session.file });
  }
  return targets;
}

function startTextPass(): Promise<void> {
  if (textPassPromise) return textPassPromise;
  textPassPromise = (async () => {
    prunePendingText();
    const targets = textTargets();
    textTotal = targets.length;
    textIndexed = 0;
    textBuilding = targets.length > 0;
    if (targets.length === 0) return;
    // One scan for the whole pass: a stat failure in any worker must consult
    // the same unreadable-dir snapshot instead of rescanning per file.
    const unreadable = makeUnreadableDirsSource();
    let next = 0;
    const workers = Math.max(1, poolSize());
    const work = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= targets.length) return;
        const { id, file } = targets[index]!;
        const session = getSnapshot().sessions.get(id);
        if (!session) {
          textIndexed += 1;
          continue;
        }
        pendingText.delete(id);
        let stat;
        try {
          stat = statSync(file);
        } catch {
          if (canRemoveMissing(file, unreadable)) removeSession(id);
          textIndexed += 1;
          continue;
        }
        const backend = getSnapshot().sessions.get(id)?.backend ?? backendOfSession(id);
        if (!backend) {
          pendingText.delete(id);
          textIndexed += 1;
          continue;
        }
        await indexFile({ file, id, mtimeMs: stat.mtimeMs, size: stat.size, backend }, true, unreadable);
        textIndexed += 1;
      }
    };
    await Promise.all(Array.from({ length: workers }, work));
  })()
    .catch((error: unknown) => {
      console.warn('[read-model] 文本索引失败', error);
    })
    .finally(() => {
      textBuilding = false;
      textPassPromise = null;
      refreshVisibility();
      scheduleBroadcast();
      schedulePersist();
    });
  return textPassPromise;
}

/* -------------------------------- pass 1 --------------------------------- */

function schedulePass1(): Promise<void> {
  if (pass1Promise) return pass1Promise;
  pass1Promise = runPass1().finally(() => {
    pass1Promise = null;
  });
  return pass1Promise;
}

async function runPass1(): Promise<void> {
  building = true;
  // A full pass re-parses every session; worktree relationships may have
  // changed while the previous projection was live.
  clearWorktreeCache();
  try {
    // A missing or unreadable root is not an empty corpus: serving an empty
    // list because the disk is unavailable would look like data loss. Each
    // backend is judged on its own root, so one missing CLI does not delete
    // the other's conversations.
    const scan = scanTranscripts();
    const readable = scan.readable;
    const files = scan.files;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (readable) {
      total = files.length;
      indexed = 0;
    }
    const visible = scanVisiblePaths();
    const seen = new Set<string>();
    // Only rows that existed before this pass can be missing from `seen`; a
    // fork or external session discovered by a dirty flush during the pass is
    // newer than the enumeration and must not be deleted.
    const preexisting = new Set(getSnapshot().sessions.keys());
    const ignoredBefore = new Set(ignored.keys());
    let next = 0;
    const workers = Math.max(1, poolSize());

    const work = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= files.length) return;
        const entry = files[index]!;
        seen.add(entry.id);
        const existing = getSnapshot().sessions.get(entry.id);
        // A visible project is parsed once: summary and text together. An
        // unknown project gets its summary first and text in Pass 2 only if
        // the config then makes it visible.
        const collectText = existing ? visible.has(existing.summary.projectPath) : false;
        await indexFile(entry, collectText, () => scan.unreadableDirs);
        indexed += 1;
        if (indexed % 20 === 0) {
          refreshVisibility();
          scheduleBroadcast();
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, work));

    if (readable) {
      // A file that disappeared while the pass ran must not leave a stale row.
      // Sessions inside a project directory that could not be listed are not
      // evidence of deletion.
      for (const id of preexisting) {
        if (seen.has(id)) continue;
        const session = getSnapshot().sessions.get(id);
        // A backend whose root was unreadable during this pass gives no
        // evidence about its sessions.
        if (session && !scan.readableBackends.has(session.backend)) continue;
        if (inUnreadableDir(session?.file, scan.unreadableDirs)) continue;
        removeSession(id);
      }
      for (const id of ignoredBefore) {
        if (!seen.has(id)) ignored.delete(id);
      }
    }

    ready = true;
    building = false;
    refreshVisibility();
    scheduleBroadcast(true);
    schedulePersist();
    await startTextPass();
  } catch (error) {
    console.warn('[read-model] 摘要索引失败', error);
  } finally {
    ready = true;
    building = false;
    scheduleBroadcast(true);
    schedulePersist();
  }
}

/* ------------------------------- reconcile ------------------------------- */

async function reconcile(): Promise<void> {
  // Worktrees move and are repaired outside Hermit; a periodic pass is the
  // cheap point to forget cached relationships instead of serving a stale main
  // checkout until the next full rebuild.
  clearWorktreeCache();
  if (building) return;
  const scan = scanTranscripts();
  if (!scan.readable) return;
  const files = scan.files;
  const byId = new Map(files.map((entry) => [entry.id, entry]));
  const preexisting = [...getSnapshot().sessions.keys()];
  let changed = false;
  let count = 0;
  for (const id of preexisting) {
    const session = getSnapshot().sessions.get(id);
    if (!session) continue;
    const entry = byId.get(id);
    if (!entry) {
      // An unreadable project directory — or a backend root that could not be
      // listed — is not an empty one.
      if (!scan.readableBackends.has(session.backend)) continue;
      if (inUnreadableDir(session.file, scan.unreadableDirs)) continue;
      if (removeSession(id)) changed = true;
      continue;
    }
    const key = fileKey(entry.mtimeMs, entry.size);
    if (key !== session.key) abandoned.delete(id);
    if (entry.file !== session.file || key !== session.key) {
      dirty.set(id, entry.file);
      changed = true;
    }
    count += 1;
    if (count % 100 === 0) await yieldToLoop();
  }
  for (const entry of files) {
    if (getSnapshot().sessions.has(entry.id)) continue;
    const key = fileKey(entry.mtimeMs, entry.size);
    if (ignored.get(entry.id) === key) continue;
    // An exhausted file is retried only when its bytes change.
    if (abandoned.get(entry.id) === key) continue;
    abandoned.delete(entry.id);
    dirty.set(entry.id, entry.file);
    changed = true;
  }
  // Recover text work that could not be queued while the projects root was
  // unreadable, and re-apply visibility after an outage.
  refreshVisibility();
  if (changed) {
    if (dirty.size > 0) scheduleDirtyFlush(0);
    // A deletion (or a file move with no reparse) changes the snapshot without
    // adding a dirty entry; flush those side effects here instead of waiting
    // for a later flush that may never come.
    if (changedIds.size > 0) scheduleBroadcast();
    if (persistDirty) schedulePersist();
  }
}

/* ------------------------------- lifecycle ------------------------------- */

/** An external `config.json` edit changes visibility; apply it immediately. */
function scheduleConfigRefresh(): void {
  if (configTimer) return;
  configTimer = setTimeout(() => {
    configTimer = null;
    refreshVisibility();
    persistDirty = true;
    schedulePersist();
    scheduleBroadcast();
  }, 250);
  configTimer.unref?.();
}

function startConfigWatch(): void {
  if (configWatcher) return;
  try {
    const dir = path.dirname(CONFIG_FILE);
    const base = path.basename(CONFIG_FILE);
    configWatcher = watch(dir, { recursive: false }, (_event, filename) => {
      // Some platforms report no filename; refreshing on every write in the
      // directory (logs, token, state) would rewrite the projection for
      // unrelated files.
      if (!filename) return;
      if (filename.toString() === base) scheduleConfigRefresh();
    });
    configWatcher.unref?.();
  } catch {
    // The config directory is not watchable (removed, permissions); API
    // writes still call notifySessionsChanged, so only external edits are lost.
    configWatcher = null;
  }
}

function stopConfigWatch(): void {
  if (configTimer) clearTimeout(configTimer);
  configTimer = null;
  configWatcher?.close();
  configWatcher = null;
}

function installPersisted(): void {
  const loaded = loadPersisted();
  if (!loaded) return;
  const snapshot = {
    sessions: loaded.sessions,
    discoveredPaths: loaded.discoveredPaths,
    builtAt: loaded.builtAt,
  };
  replaceSnapshot(snapshot);
  // A projection can outlive a move or deletion. Drop rows whose file is gone,
  // and repoint the ones that still exist under another cwd, before serving
  // them: a stale `file` makes every detail read fail.
  //
  // A missing/unreadable root proves nothing about individual sessions, so it
  // must not be treated as "every file is gone". One scan also keeps this
  // linear instead of running a full corpus walk per stale row.
  let repaired = false;
  {
    const scan = scanTranscripts();
    const byId = new Map(scan.files.map((entry) => [entry.id, entry]));
    for (const [id, session] of snapshot.sessions) {
      if (existsSync(session.file)) continue;
      // `existsSync` is false under an unreadable project directory too; that
      // is an outage, not evidence the session was deleted.
      if (!scan.readableBackends.has(session.backend)) continue;
      if (inUnreadableDir(session.file, scan.unreadableDirs)) continue;
      const entry = byId.get(id);
      if (entry) {
        session.file = entry.file;
      } else {
        snapshot.sessions.delete(id);
        loaded.units.delete(id);
      }
      repaired = true;
    }
  }
  if (repaired) persistDirty = true;
  // The persisted text is only trusted for projects the *current* config
  // still shows; a removed or hidden project must not keep searchable text.
  const visible = knownProjectPaths();
  for (const [id, units] of loaded.units) {
    const session = snapshot.sessions.get(id);
    if (!session || !visible.has(session.summary.projectPath)) {
      // The config changed while this copy sat on disk; do not serve text the
      // sidebar no longer shows, and rewrite the file without it.
      persistDirty = true;
      continue;
    }
    session.units = units;
  }
  ready = true;
  builtAt = loaded.builtAt;
}

/**
 * Load the persisted projection and start the background passes. Idempotent.
 * `notify` is how a finished batch reaches WebSocket clients.
 */
export function startReadModel(options: { notifySessionsChanged: (ids: string[]) => void }): void {
  if (started) return;
  started = true;
  notifySessions = options.notifySessionsChanged;
  installPersisted();
  building = true;
  void schedulePass1();
  startConfigWatch();
  reconcileTimer = setInterval(() => void reconcile(), RECONCILE_MS);
  reconcileTimer.unref?.();
}

/**
 * The single incremental entry point. A transcript change sets `reparse`; a
 * pin/archive/model/project-config or title-overlay change only needs a
 * broadcast naming the affected ids (and, for a project change, a visibility
 * recompute). Empty ids keep the "refresh everything" broadcast.
 */
export function notifySessionsChanged(ids: string[], options: { reparse?: boolean } = {}): void {
  if (!started) return;
  if (options.reparse !== false) {
    for (const id of ids) {
      dirty.set(id, undefined);
      clearRetry(id);
    }
    if (ids.length > 0) scheduleDirtyFlush();
    return;
  }
  // Metadata-only changes never touch the transcript, so nothing enters the
  // dirty queue; still name the ids in the broadcast or clients cannot know
  // which session changed.
  for (const id of ids) changedIds.add(id);
  refreshVisibility();
  persistDirty = true;
  schedulePersist();
  scheduleBroadcast();
}

/** Stop timers; used by tests and a clean shutdown. */
export async function shutdownReadModel(): Promise<void> {
  if (dirtyTimer) clearTimeout(dirtyTimer);
  if (broadcastTimer) clearTimeout(broadcastTimer);
  if (persistTimer) clearTimeout(persistTimer);
  if (reconcileTimer) clearInterval(reconcileTimer);
  dirtyTimer = null;
  broadcastTimer = null;
  persistTimer = null;
  reconcileTimer = null;
  stopConfigWatch();
  for (const retry of retries.values()) {
    if (retry.timer) clearTimeout(retry.timer);
  }
  retries.clear();
  await Promise.allSettled([pass1Promise ?? Promise.resolve(), textPassPromise ?? Promise.resolve()]);
  // The 8s debounce may still hold the last change; write it before exit.
  if (persistDirty) await persistNow();
  started = false;
}

/** Test hook: replace the projection without touching disk. */
export function __setReadModelForTests(sessions: ReadModelSession[]): void {
  resetSnapshot();
  for (const session of sessions) getSnapshot().sessions.set(session.id, session);
}

/** Test hook: clear module state so a new corpus can be scanned in-process. */
export function __resetReadModelForTests(): void {
  resetSnapshot();
  ready = false;
  building = false;
  textBuilding = false;
  indexed = 0;
  total = 0;
  textIndexed = 0;
  textTotal = 0;
  degraded = false;
  builtAt = null;
  epoch = 0;
  dirty.clear();
  ignored.clear();
  pendingText.clear();
  changedIds.clear();
  abandoned.clear();
  for (const retry of retries.values()) {
    if (retry.timer) clearTimeout(retry.timer);
  }
  retries.clear();
  persistDirty = false;
  retryBaseMs = 500;
}

/** Test hook: run one reconcile step. */
export async function __reconcileForTests(): Promise<void> {
  await reconcile();
}

/** Test hook: queue text requests without running a pass. */
export function __seedPendingTextForTests(ids: string[]): void {
  for (const id of ids) pendingText.add(id);
}

/** Test hook: prune the queue and report what is still eligible. */
export function __prunePendingTextForTests(): string[] {
  prunePendingText();
  return [...pendingText];
}

/** Test hook: drive the real retry path without waiting out the backoff. */
export function __scheduleRetryForTests(id: string, file: string, key: string): void {
  scheduleRetry(id, file, key);
}

/** Test hook: the bytes an id was abandoned on, if any. */
export function __abandonedForTests(id: string): string | undefined {
  return abandoned.get(id);
}

/** Test hook: lower the backoff so real timers run quickly. */
export function __setRetryBaseForTests(ms: number): void {
  retryBaseMs = ms;
}
