import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { ClaudeSettingsScope } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import { writeFileAtomically } from './fsutil.js';

/**
 * Snapshots of a settings file taken just before Hermit overwrites it.
 *
 * This is not protection against a file Claude Code refuses — the write path
 * already validates through the CLI's own resolver and rolls back. What it
 * covers is the case validation cannot see: a change that is valid schema and
 * valid JSON but wrong in meaning (a permission list cleared, half of a file
 * removed in the raw editor). Nothing detects that except a copy of what was
 * there before.
 */
const BACKUPS_DIR = path.join(STATE_DIR, 'settings-backups');

/** How many snapshots to keep per settings file. */
const KEEP = 20;

interface SettingsSnapshotInfo {
  /** Opaque id: timestamp plus a random suffix so two writes in the same ms differ. */
  id: string;
  /** ISO time the snapshot was taken. */
  at: string;
  bytes: number;
}

interface SnapshotBody {
  /** The real settings file this came from, for the UI to show. */
  path: string;
  scope: ClaudeSettingsScope;
  at: string;
  text: string;
}

function dirFor(file: string): string {
  // Keyed by the settings path rather than its symlink target, so the list is
  // stable even if the link is repointed. Hashed rather than truncated: two
  // project settings files share most of their path, and a prefix would collapse
  // them into one directory.
  const key = createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 24);
  return path.join(BACKUPS_DIR, key);
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
}

const ID_PATTERN = /^\d{10,16}-[0-9a-f]{6}$/;

/**
 * Snapshots are ordered by id, so the suffix has to grow with each write. A
 * random suffix made two snapshots taken in the same millisecond sort in
 * arbitrary order, and the prune then kept the wrong one as "newest". The
 * counter is per process; the timestamp keeps the order across restarts.
 */
let lastStamp = 0;
let sequence = 0;

function nextSnapshotId(): string {
  const now = Date.now();
  const stamp = now > lastStamp ? now : lastStamp + 1;
  lastStamp = stamp;
  sequence = (sequence + 1) % 0x1000000;
  return `${stamp}-${sequence.toString(16).padStart(6, '0')}`;
}

/**
 * Records what a settings file looked like before it is replaced.
 *
 * Called only after a write has been accepted, so a rejected write leaves no
 * snapshot behind. Identical content is skipped: rewriting the same bytes is not
 * a change anyone needs to undo.
 */
export function snapshotBeforeWrite(
  file: string,
  scope: ClaudeSettingsScope,
  previousText: string | null,
  nextText: string,
): void {
  if (previousText === null || previousText === nextText) return;
  const dir = dirFor(file);
  ensureDir(dir);
  const taken = new Date();
  const id = nextSnapshotId();
  const body: SnapshotBody = {
    path: path.resolve(file),
    scope,
    at: taken.toISOString(),
    text: previousText,
  };
  writeFileAtomically(path.join(dir, `${id}.json`), JSON.stringify(body, null, 2) + '\n', 0o600);
  prune(dir);
}

/** Newest first. Unreadable snapshots are skipped rather than breaking the list. */
export function listSnapshots(file: string): SettingsSnapshotInfo[] {
  const dir = dirFor(file);
  if (!existsSync(dir)) return [];
  const out: SettingsSnapshotInfo[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!ID_PATTERN.test(id)) continue;
    try {
      const stat = statSync(path.join(dir, name));
      out.push({
        id,
        at: new Date(Number(id.split('-')[0])).toISOString(),
        bytes: stat.size,
      });
    } catch {
      /* a snapshot that vanished between listing and stat is not an error */
    }
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/**
 * The raw text of one snapshot. `id` is validated against the strict pattern
 * above before it touches the filesystem, so it cannot address another file.
 */
export function readSnapshot(file: string, id: string): string | null {
  if (!ID_PATTERN.test(id)) return null;
  const target = path.join(dirFor(file), `${id}.json`);
  if (!existsSync(target)) return null;
  try {
    const body = JSON.parse(readFileSync(target, 'utf8')) as SnapshotBody;
    return typeof body.text === 'string' ? body.text : null;
  } catch {
    return null;
  }
}

/** Drops the oldest snapshots beyond `KEEP`. */
function prune(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return;
  }
  // Ids start with a fixed-width millisecond timestamp, so lexical order is
  // chronological order.
  names.sort();
  for (const name of names.slice(0, Math.max(0, names.length - KEEP))) {
    try {
      unlinkSync(path.join(dir, name));
    } catch {
      /* pruning is best effort; a leftover snapshot is harmless */
    }
  }
}
