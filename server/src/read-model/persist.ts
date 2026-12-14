import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentBackend, SessionSummary } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
import type { ReadModelSession, ReadModelSnapshot } from './model.js';

/**
 * The read model's on-disk projection.
 *
 * `sessions` carries every conversation's metadata (archived and invisible
 * projects included), so a restart has the full list immediately. `units`
 * carries search text only for visible projects — the same privacy rule the
 * old `search-index.json` followed. The file is disposable: a version or shape
 * mismatch is dropped and rebuilt.
 */

// 5: `turnEnded` became persisted with the summary (it is a fact about the
// transcript's last turn, not a live status). A v4 projection lacked it, so
// an SDK writer that was already idle at boot kept its stale registry spinner.
// 6: `updatedAt` means the latest human prompt, not the newest row or file
// mtime. A v5 projection would keep ranking resumed sessions by bookkeeping
// writes until each transcript is re-parsed.
// 7: a session records its backend. A v6 projection cannot say which parser
// owns a file, and guessing would mis-read one backend's transcript with
// another's rules.
// 8: a Codex goal counts as user intent. A v7 projection hid goal-first
// sessions (no user message) and gave them no title.
// 9: a completed Codex goal is published with the summary and becomes a
// completion notice in its turn. A v8 projection had neither.
export const READ_MODEL_VERSION = 9;
export const READ_MODEL_FILE = path.join(STATE_DIR, 'read-model.json');

interface PersistedSession {
  key: string;
  file: string;
  backend: AgentBackend;
  summary: SessionSummary;
  substantive: boolean;
}

interface PersistedReadModel {
  version: 9;
  builtAt: string;
  discoveredPaths: string[];
  sessions: Record<string, PersistedSession>;
  units: Record<string, SearchUnit[]>;
}

interface LoadedReadModel {
  sessions: Map<string, ReadModelSession>;
  discoveredPaths: Set<string>;
  builtAt: string | null;
  units: Map<string, SearchUnit[]>;
}

function isUnit(value: unknown): value is SearchUnit {
  if (!value || typeof value !== 'object') return false;
  const unit = value as Partial<SearchUnit>;
  return (
    typeof unit.id === 'string' &&
    typeof unit.itemId === 'string' &&
    typeof unit.text === 'string' &&
    (unit.timestamp === null || typeof unit.timestamp === 'string') &&
    (unit.turnId === undefined || typeof unit.turnId === 'string') &&
    (unit.role === 'user' || unit.role === 'assistant' || unit.role === 'recap')
  );
}

function isSummary(value: unknown): value is SessionSummary {
  if (!value || typeof value !== 'object') return false;
  const summary = value as Partial<SessionSummary>;
  return (
    typeof summary.id === 'string' &&
    typeof summary.projectId === 'string' &&
    typeof summary.projectPath === 'string' &&
    typeof summary.title === 'string' &&
    typeof summary.updatedAt === 'string' &&
    (summary.createdAt === null || typeof summary.createdAt === 'string') &&
    (summary.preview === undefined || typeof summary.preview === 'string') &&
    typeof summary.messageCount === 'number'
  );
}

function isPersistedSession(value: unknown): value is PersistedSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Partial<PersistedSession>;
  return (
    typeof session.key === 'string' &&
    typeof session.file === 'string' &&
    (session.backend === 'claude-code' || session.backend === 'codex') &&
    typeof session.substantive === 'boolean' &&
    isSummary(session.summary)
  );
}

/**
 * Read the persisted projection. Any structural problem discards the whole
 * file: it is a cache, and a partial load would make the list disagree with
 * itself.
 */
export function loadPersisted(): LoadedReadModel | null {
  if (!existsSync(READ_MODEL_FILE)) return null;
  try {
    const payload = JSON.parse(readFileSync(READ_MODEL_FILE, 'utf8')) as Partial<PersistedReadModel>;
    if (payload.version !== READ_MODEL_VERSION) return null;
    if (!payload.sessions || typeof payload.sessions !== 'object') return null;
    if (!payload.units || typeof payload.units !== 'object') return null;

    const sessions = new Map<string, ReadModelSession>();
    for (const [id, value] of Object.entries(payload.sessions)) {
      if (!isPersistedSession(value)) continue;
      sessions.set(id, {
        id,
        backend: value.backend,
        file: value.file,
        key: value.key,
        summary: value.summary,
        substantive: value.substantive,
      });
    }

    const units = new Map<string, SearchUnit[]>();
    for (const [id, list] of Object.entries(payload.units)) {
      if (!sessions.has(id) || !Array.isArray(list)) continue;
      if (!list.every(isUnit)) continue;
      units.set(id, list);
    }

    const discoveredPaths = new Set<string>();
    if (Array.isArray(payload.discoveredPaths)) {
      for (const candidate of payload.discoveredPaths) {
        if (typeof candidate === 'string' && candidate) discoveredPaths.add(candidate);
      }
    }

    return {
      sessions,
      discoveredPaths,
      builtAt: typeof payload.builtAt === 'string' ? payload.builtAt : null,
      units,
    };
  } catch {
    // A corrupt cache is only a cache; the first pass rebuilds it.
    return null;
  }
}

function yieldToLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Serialize in bounded chunks, yielding to the event loop between them. A
 * single `JSON.stringify` over a multi-megabyte projection would block HTTP
 * for the duration; this keeps each turn short.
 *
 * The total work is still O(bytes) on the main thread. At the current corpus
 * (341 sessions, ~2 GB) serialization is tens of milliseconds; a 20k-session
 * corpus would need this moved to a worker (recorded as a known limit).
 */
async function serializePersisted(payload: PersistedReadModel): Promise<string> {
  const parts: string[] = [];
  parts.push(`{"version":${READ_MODEL_VERSION},"builtAt":`);
  parts.push(JSON.stringify(payload.builtAt));
  parts.push(',"discoveredPaths":');
  parts.push(JSON.stringify(payload.discoveredPaths));
  parts.push(',"sessions":{');

  const sessions = Object.entries(payload.sessions);
  for (let index = 0; index < sessions.length; index += 1) {
    const [id, session] = sessions[index]!;
    if (index > 0) parts.push(',');
    parts.push(JSON.stringify(id));
    parts.push(':');
    parts.push(JSON.stringify(session));
    if (index > 0 && index % 100 === 0) await yieldToLoop();
  }

  parts.push('},"units":{');
  const units = Object.entries(payload.units);
  for (let index = 0; index < units.length; index += 1) {
    const [id, list] = units[index]!;
    if (index > 0) parts.push(',');
    parts.push(JSON.stringify(id));
    parts.push(':');
    parts.push(JSON.stringify(list));
    if (index > 0 && index % 25 === 0) await yieldToLoop();
  }
  parts.push('}}');
  return parts.join('');
}

/** Build the persisted shape from the live snapshot. */
export function buildPersisted(snapshot: ReadModelSnapshot): PersistedReadModel {
  const sessions: Record<string, PersistedSession> = {};
  const units: Record<string, SearchUnit[]> = {};
  const discovered = new Set(snapshot.discoveredPaths);
  for (const [id, session] of snapshot.sessions) {
    // `activity` names a step of an open turn; replaying it after a restart
    // would draw work that already stopped. `turnEnded` is different — it is
    // the transcript's own last-turn verdict, so it must survive: an external
    // SDK writer that went idle before boot still needs its stale registry
    // `busy` suppressed.
    const { activity: _activity, ...summary } = session.summary;
    sessions[id] = {
      key: session.key,
      file: session.file,
      backend: session.backend,
      summary,
      substantive: session.substantive,
    };
    discovered.add(session.summary.projectPath);
    if (session.units) units[id] = session.units;
  }
  return {
    version: 9,
    builtAt: new Date().toISOString(),
    discoveredPaths: [...discovered],
    sessions,
    units,
  };
}

/**
 * Atomic write: a temp file in the same directory, then a rename. The random
 * suffix keeps two writers in the same millisecond from truncating each other.
 */
export async function savePersisted(payload: PersistedReadModel): Promise<boolean> {
  const temp = `${READ_MODEL_FILE}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    mkdirSync(path.dirname(READ_MODEL_FILE), { recursive: true, mode: 0o700 });
    const text = await serializePersisted(payload);
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, READ_MODEL_FILE);
    return true;
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* the temp file may not exist */
    }
    console.warn('[read-model] 写入投影失败', error);
    return false;
  }
}
