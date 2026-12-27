import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ScanResult, ScannedFile } from '../../agent/registry.js';
import { currentIndexedFile, requestSessionProbe } from '../../read-model/session-index.js';
import { archivedSessionsDir, currentRollout, parseRolloutFileName, preferPlain, sessionsDir } from './io.js';

/**
 * Enumerating rollout files.
 *
 * Layout: `<codex home>/sessions/YYYY/MM/DD/rollout-<ISO time>-<uuid>.jsonl`.
 * The id is the trailing uuid, so a file is identified without opening it.
 * An edit-and-resend rewrites the branch into
 * `rollout-<ISO time>-<threadId>_<fileId>.jsonl`: the thread id stays the
 * conversation's identity, so both names belong to one thread and the newest
 * file is the one the reader should show.
 *
 * Archiving moves a rollout to `<codex home>/archived_sessions/` (possibly
 * with the same date directories), or leaves a packed `.jsonl.zst` in place.
 * Both roots are scanned, and a packed archive is read through the shared
 * transcript layer: a moved or compressed thread is the same conversation, not
 * a deletion. A plain file and its packed copy are one physical rollout, so the
 * plain one is preferred when both exist.
 */

/** sessions / year / month / day — deeper directories are not part of the layout. */
const MAX_DEPTH = 4;

/** Live and archived rollout roots, in the order a copy should be preferred. */
function rolloutRoots(): string[] {
  return [sessionsDir(), archivedSessionsDir()];
}

export function scanCodex(): ScanResult & { candidates: ScannedFile[] } {
  const unreadableDirs = new Set<string>();
  const byId = new Map<
    string,
    {
      file: string;
      threadId: string;
      fileId: string | null;
      packed: boolean;
      mtimeMs: number;
      size: number;
    }[]
  >();
  const walk = (dir: string, depth: number): void => {
    const entries = listDir(dir, unreadableDirs);
    if (entries === null) return;
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) walk(full, depth + 1);
        continue;
      }
      const name = parseRolloutFileName(entry.name);
      if (!name) continue;
      let mtimeMs = 0;
      let size = 0;
      try {
        const stat = statSync(full);
        mtimeMs = stat.mtimeMs;
        size = stat.size;
      } catch {
        continue;
      }
      const group = byId.get(name.threadId);
      const candidate = {
        file: full,
        threadId: name.threadId,
        fileId: name.fileId,
        packed: name.packed,
        mtimeMs,
        size,
      };
      if (group) group.push(candidate);
      else byId.set(name.threadId, [candidate]);
    }
  };

  let readable = false;
  for (const root of rolloutRoots()) {
    if (!existsSync(root)) continue;
    // A root that exists but cannot be listed is not evidence that its
    // conversations were deleted, so it does not make the scan unreadable
    // either; it is recorded in `unreadableDirs`.
    if (listDir(root, unreadableDirs) === null) continue;
    readable = true;
    walk(root, 1);
  }
  const files: ScannedFile[] = [];
  const candidates: ScannedFile[] = [];
  for (const [id, group] of byId) {
    for (const candidate of group) {
      candidates.push({
        file: candidate.file,
        id,
        mtimeMs: candidate.mtimeMs,
        size: candidate.size,
      });
    }
    // A copied or moved thread leaves two physical files under the same id;
    // an edit adds replacement files. The chain head is the current branch.
    const current = currentRollout(preferPlain(group));
    if (current) files.push({ file: current.file, id, mtimeMs: current.mtimeMs, size: current.size });
  }
  return { files, candidates, unreadableDirs, readable };
}

function listDir(dir: string, unreadableDirs: Set<string>) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    unreadableDirs.add(dir);
    return null;
  }
}

/** `rootReadable` is the cheap liveness probe behind "the corpus vanished". */
export function rootReadable(): boolean {
  for (const root of rolloutRoots()) {
    try {
      readdirSync(root);
      return true;
    } catch {
      /* try the next root */
    }
  }
  return false;
}

/**
 * Find one thread's file without opening any transcript. The walk lives with
 * the reader because a fork's history is read from the same corpus.
 */
export function codexTranscriptFile(id: string): string | null {
  const indexed = currentIndexedFile(id, 'codex');
  if (indexed) return indexed.file;
  if (id) void requestSessionProbe(id, 'codex', { reason: 'codex-transcript-file', throttle: true });
  return null;
}
