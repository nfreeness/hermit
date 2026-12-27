import { existsSync, watch, type FSWatcher, type Stats } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { archivedSessionsDir, codexHome, parseRolloutFileName, sessionsDir } from './rollout/io.js';
import { codexIndexPath, codexNamesSnapshot, refreshCodexNames } from './rollout/names.js';

/**
 * `fs.watch` can delay or drop the rename event (heavy load, network mount,
 * editor save). The async key probe is a fallback so a written index is still
 * picked up without waiting for a hot read or a restart.
 */
const INDEX_POLL_MS = 1_000;

async function pollCodexIndex(): Promise<void> {
  let info: Stats | null = null;
  try {
    info = await statAsync(codexIndexPath());
  } catch {
    info = null;
  }
  const known = codexNamesSnapshot().key;
  if (!info) {
    if (known) await refreshCodexNames({ force: true });
    return;
  }
  if (known && known.mtimeMs === info.mtimeMs && known.size === info.size) return;
  await refreshCodexNames({ force: true });
}

/**
 * Watch the Codex transcript trees and report the session id of every write.
 *
 * Layout is `sessions/YYYY/MM/DD/rollout-<timestamp>-<uuid>.jsonl`, so the id
 * is the tail of the file name, not the whole stem. Both the live tree and the
 * archive are watched: archiving moves a rollout out of `sessions` (or replaces
 * it with a `.jsonl.zst`), and that is a change to the same conversation, not a
 * deletion. A watcher that dies is retried with backoff: transcripts keep being
 * written while the server is up, and losing the watcher would only show up as
 * stale conversations.
 */
export function watchCodexSessions(onChange: (sessionId: string, file: string) => void): () => void {
  const roots = [sessionsDir(), archivedSessionsDir()];
  const watchers = new Map<string, FSWatcher>();
  let retry: NodeJS.Timeout | null = null;
  let indexPoll: NodeJS.Timeout | null = null;
  let delay = 1_000;
  let closed = false;

  const scheduleRetry = (): void => {
    if (closed || retry) return;
    retry = setTimeout(() => {
      retry = null;
      start();
    }, delay);
    retry.unref?.();
    delay = Math.min(30_000, delay * 2);
  };

  const start = (): void => {
    if (closed) return;
    let pending = false;
    for (const root of roots) {
      if (watchers.has(root)) continue;
      if (!existsSync(root)) {
        // A root may appear later (the first archived thread creates it).
        pending = true;
        continue;
      }
      try {
        const instance = watch(root, { recursive: true }, (_event, filename) => {
          const name = filename ? String(filename) : null;
          const id = sessionIdFromRolloutFile(name);
          if (id && name) onChange(id, path.join(root, name));
        });
        watchers.set(root, instance);
        const drop = (): void => {
          if (watchers.get(root) !== instance) return;
          watchers.delete(root);
          try {
            instance.close();
          } catch {
            /* already closed */
          }
          scheduleRetry();
        };
        instance.on('error', drop);
        instance.on('close', drop);
      } catch {
        pending = true;
      }
    }
    // The rename index is its own file directly under CODEX_HOME. Watch the
    // non-recursive parent so later file creation is seen too, and filter to
    // that one name; no extra existsSync probe is needed (watch throws while
    // the directory is missing, which reuses this loop's backoff).
    const home = codexHome();
    if (!watchers.has(home)) {
      try {
        const instance = watch(home, { recursive: false }, (_event, filename) => {
          if (!filename || path.basename(String(filename)) !== 'session_index.jsonl') return;
          void refreshCodexNames({ force: true }).catch(() => undefined);
        });
        watchers.set(home, instance);
        // Reading the index when the watcher starts (not only on later
        // events) covers names written while the directory was missing or
        // between retry attempts; a startup refresh must not depend on an
        // fs.watch event arriving for a file that already exists.
        void refreshCodexNames({ force: true }).catch(() => undefined);
        const drop = (): void => {
          if (watchers.get(home) !== instance) return;
          watchers.delete(home);
          try {
            instance.close();
          } catch {
            /* already closed */
          }
          scheduleRetry();
        };
        instance.on('error', drop);
        instance.on('close', drop);
      } catch {
        pending = true;
      }
    }
    if (pending) scheduleRetry();
    else delay = 1_000;
  };

  start();
  indexPoll = setInterval(() => {
    void pollCodexIndex().catch(() => undefined);
  }, INDEX_POLL_MS);
  indexPoll.unref?.();

  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    retry = null;
    if (indexPoll) clearInterval(indexPoll);
    indexPoll = null;
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
    }
    watchers.clear();
  };
}

/**
 * `.../rollout-2026-11-28T15-26-34-<uuid>.jsonl` → `<uuid>`.
 *
 * An edit writes `...-<threadId>_<fileId>.jsonl`; its write is still a write
 * to that thread, so the name parser reports the thread id, never the file id.
 * A packed rollout keeps the same name with `.zst` appended.
 */
export function sessionIdFromRolloutFile(filename: string | null): string | null {
  if (!filename) return null;
  return parseRolloutFileName(path.basename(filename))?.threadId ?? null;
}
