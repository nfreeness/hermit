import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CLAUDE_CONFIG_DIR } from '../config.js';

/**
 * Claude Code background sessions live under `<config>/jobs/<shortId>`. A
 * plain `--resume` is refused while the job exists — including after the job
 * finished (`state: "done"`) — and only a stopped job releases the transcript
 * to a foreground process. Hermit reads the same ownership before it tries to
 * resume, instead of spawning a CLI that exits with code 1.
 */
const JOBS_DIR = path.join(CLAUDE_CONFIG_DIR, 'jobs');
const CACHE_MS = 400;
const SHORT_ID = /^[0-9a-f]{8}$/i;

/** Short ids of background jobs that still own their conversation. */
export function backgroundOwnedIds(jobsDir: string): Set<string> {
  const owned = new Set<string>();
  let entries: string[];
  try {
    entries = readdirSync(jobsDir);
  } catch {
    return owned;
  }
  for (const name of entries) {
    if (!SHORT_ID.test(name)) continue;
    const dir = path.join(jobsDir, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    try {
      const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { state?: unknown };
      if (state.state === 'stopped') continue;
    } catch {
      // A state file can be mid-write; the job directory still exists, and the
      // CLI keeps refusing to resume a session whose job it cannot read.
    }
    owned.add(name.toLowerCase());
  }
  return owned;
}

let cached: { at: number; owned: Set<string> } | null = null;

/** Rescan now, so a caller that reacts to an ownership change sees it. */
export function refreshClaudeBackgroundOwnedIds(): Set<string> {
  cached = { at: Date.now(), owned: backgroundOwnedIds(JOBS_DIR) };
  return cached.owned;
}

/** Whether Claude Code's background runtime still owns this session. */
export function isClaudeBackgroundOwned(sessionId: string): boolean {
  if (!sessionId) return false;
  const now = Date.now();
  if (!cached || now - cached.at >= CACHE_MS) {
    cached = { at: now, owned: backgroundOwnedIds(JOBS_DIR) };
  }
  return cached.owned.has(sessionId.slice(0, 8).toLowerCase());
}
