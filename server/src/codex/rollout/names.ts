import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { codexHome } from './io.js';

/**
 * The runtime's own thread names.
 *
 * `thread/name/set` does not touch the rollout: the name lives in
 * `session_index.jsonl`, one JSON line per rename, newest line winning. The
 * sidebar reads it here so a native rename is visible without inventing a row
 * inside the transcript. A rollout's first prompt remains the fallback.
 *
 * The file is small and rewritten rarely, so the cache is keyed by its stat;
 * a server that lists sessions often never pays for more than one read.
 */
let cache: { path: string; key: string; names: Map<string, string> } | null = null;

function indexPath(): string {
  return path.join(codexHome(), 'session_index.jsonl');
}

function names(): Map<string, string> {
  const file = indexPath();
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return new Map();
  }
  const key = `${stat.mtimeMs}:${stat.size}`;
  if (cache && cache.path === file && cache.key === key) return cache.names;

  const parsed = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return new Map();
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // A half-written line is not a name; the next rename appends another.
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id : null;
    const name = typeof record.thread_name === 'string' ? record.thread_name.trim() : '';
    if (!id || !name) continue;
    parsed.set(id, name);
  }
  cache = { path: file, key, names: parsed };
  return parsed;
}

/** The native name for one thread, or null when the runtime has none. */
export function codexThreadName(id: string): string | null {
  return names().get(id) ?? null;
}
