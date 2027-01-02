import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentBackend, SessionSummary } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
import { isSearchRole } from '../search/session-search.js';
import type { ReadModelSession, ReadModelSnapshot } from './model.js';
import { READ_MODEL_VERSION } from './store-schema.js';

export { READ_MODEL_VERSION } from './store-schema.js';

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
// 10: each session records the parser version that produced its summary and
// units, and `ignored` keeps the negative parse conclusions (child threads,
// command-only transcripts and header-less rollouts) with their own key,
// backend and parser version so an unchanged corpus does not re-parse them on
// every start. Bumping a
// backend's parser version invalidates only that backend; v7/v9 projections
// had no parser version and load as stale entries (parserVersion 0), so the
// first bounded pass rebuilds them once.
// 11: sessions record search-unit truncation (`unitsTruncated`/`unitsDropped`)
// so bounded search text survives a restart and stays attributable to the
// session; the projection also enforces a shared unit budget. A v10
// projection loads as stale entries (parserVersion 0) and is rebuilt once.
//
// Bump rules: parser output changes (summary, units, pulse, title, branch,
// goal, ...) bump PARSER_VERSION for that backend only. Persisted shape,
// field validation or version recognition changes bump READ_MODEL_VERSION and
// must either migrate old shapes or explicitly accept a rebuild.
export const READ_MODEL_FILE = path.join(STATE_DIR, 'read-model.json');

export interface PersistedSession {
  key: string;
  file: string;
  backend: AgentBackend;
  parserVersion: number;
  summary: SessionSummary;
  substantive: boolean;
  unitsTruncated?: boolean;
  unitsDropped?: number;
}

export interface PersistedReadModel {
  version: number;
  builtAt: string;
  discoveredPaths: string[];
  sessions: Record<string, PersistedSession>;
  units: Record<string, SearchUnit[]>;
  ignored: Record<string, PersistedIgnored>;
}

/** A transcript that parsed cleanly but is not a session of its own. */
export interface PersistedIgnored {
  key: string;
  file: string;
  backend: AgentBackend;
  parserVersion: number;
}

/** Old projections whose shape can still seed the list while rewriting. */
export const STALE_LOADABLE_VERSIONS = new Set([7, 9, 10]);

export interface LoadedReadModel {
  version: number;
  sessions: Map<string, ReadModelSession>;
  discoveredPaths: Set<string>;
  builtAt: string | null;
  units: Map<string, SearchUnit[]>;
  ignored: Map<string, PersistedIgnored>;
}

let writeCount = 0;
let writtenBytes = 0;

/** Actual bytes accepted by the read-model writer (same-size rewrites count). */
export function readModelWriteStats(): { writes: number; bytes: number } {
  return { writes: writeCount, bytes: writtenBytes };
}

/** Add one accepted persistence write (SQLite batches or legacy JSON saves). */
export function recordReadModelWrite(writes: number, bytes: number): void {
  writeCount += Math.max(0, writes);
  writtenBytes += Math.max(0, bytes);
}

export function isUnit(value: unknown): value is SearchUnit {
  if (!value || typeof value !== 'object') return false;
  const unit = value as Partial<SearchUnit>;
  return (
    typeof unit.id === 'string' &&
    typeof unit.itemId === 'string' &&
    typeof unit.text === 'string' &&
    (unit.timestamp === null || typeof unit.timestamp === 'string') &&
    (unit.turnId === undefined || typeof unit.turnId === 'string') &&
    isSearchRole(unit.role)
  );
}

export function isSummary(value: unknown): value is SessionSummary {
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

export function isParserVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isPersistedIgnored(value: unknown): value is PersistedIgnored {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<PersistedIgnored>;
  return (
    typeof record.key === 'string' &&
    typeof record.file === 'string' &&
    (record.backend === 'claude-code' || record.backend === 'codex') &&
    isParserVersion(record.parserVersion)
  );
}

export function isPersistedSession(value: unknown, requireParserVersion: boolean): value is PersistedSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Partial<PersistedSession>;
  return (
    typeof session.key === 'string' &&
    typeof session.file === 'string' &&
    (session.backend === 'claude-code' || session.backend === 'codex') &&
    (!requireParserVersion || isParserVersion(session.parserVersion)) &&
    typeof session.substantive === 'boolean' &&
    (session.unitsTruncated === undefined || typeof session.unitsTruncated === 'boolean') &&
    (session.unitsDropped === undefined ||
      (typeof session.unitsDropped === 'number' &&
        Number.isInteger(session.unitsDropped) &&
        session.unitsDropped >= 0)) &&
    isSummary(session.summary)
  );
}

/**
 * Parse a legacy JSON projection payload. Shared by the legacy fallback path
 * and the store worker's one-time SQLite import. Any structural problem
 * discards the whole file: it is a cache, and a partial load would make the
 * list disagree with itself.
 */
export function parsePersistedPayload(payload: unknown): LoadedReadModel | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Partial<PersistedReadModel>;
  const version = record.version;
  if (typeof version !== 'number') return null;
  const current = version === READ_MODEL_VERSION;
  if (!current && !STALE_LOADABLE_VERSIONS.has(version)) return null;
  if (!record.sessions || typeof record.sessions !== 'object') return null;
  if (!record.units || typeof record.units !== 'object') return null;

  const sessions = new Map<string, ReadModelSession>();
  for (const [id, value] of Object.entries(record.sessions)) {
    if (!isPersistedSession(value, current)) continue;
    sessions.set(id, {
      id,
      backend: value.backend,
      file: value.file,
      key: value.key,
      parserVersion: current ? value.parserVersion : 0,
      summary: value.summary,
      substantive: value.substantive,
      ...(current && value.unitsTruncated === true ? { unitsTruncated: true } : {}),
      ...(current && typeof value.unitsDropped === 'number' && value.unitsDropped > 0
        ? { unitsDropped: value.unitsDropped }
        : {}),
    });
  }

  const units = new Map<string, SearchUnit[]>();
  for (const [id, list] of Object.entries(record.units)) {
    if (!sessions.has(id) || !Array.isArray(list)) continue;
    if (!list.every(isUnit)) continue;
    units.set(id, list);
  }
  for (const [id, session] of sessions) {
    if (units.has(id)) continue;
    delete session.unitsTruncated;
    delete session.unitsDropped;
  }

  const discoveredPaths = new Set<string>();
  if (Array.isArray(record.discoveredPaths)) {
    for (const candidate of record.discoveredPaths) {
      if (typeof candidate === 'string' && candidate) discoveredPaths.add(candidate);
    }
  }

  const ignored = new Map<string, PersistedIgnored>();
  if (current && record.ignored && typeof record.ignored === 'object' && !Array.isArray(record.ignored)) {
    for (const [id, value] of Object.entries(record.ignored)) {
      if (sessions.has(id) || !isPersistedIgnored(value)) continue;
      ignored.set(id, {
        key: value.key,
        file: value.file,
        backend: value.backend,
        parserVersion: value.parserVersion,
      });
    }
  }

  return {
    version,
    sessions,
    discoveredPaths,
    builtAt: typeof record.builtAt === 'string' ? record.builtAt : null,
    units,
    ignored,
  };
}

export function parsePersistedText(text: string): LoadedReadModel | null {
  try {
    return parsePersistedPayload(JSON.parse(text));
  } catch {
    // A corrupt cache is only a cache; the first pass rebuilds it.
    return null;
  }
}

/** Read the legacy JSON projection from disk (fallback/test/import path). */
export function loadPersisted(): LoadedReadModel | null {
  if (!existsSync(READ_MODEL_FILE)) return null;
  try {
    return parsePersistedText(readFileSync(READ_MODEL_FILE, 'utf8'));
  } catch {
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
  parts.push('},"ignored":{');
  const ignored = Object.entries(payload.ignored);
  for (let index = 0; index < ignored.length; index += 1) {
    const [id, record] = ignored[index]!;
    if (index > 0) parts.push(',');
    parts.push(JSON.stringify(id));
    parts.push(':');
    parts.push(JSON.stringify(record));
    if (index > 0 && index % 200 === 0) await yieldToLoop();
  }
  parts.push('}}');
  return parts.join('');
}

/** Build the persisted shape from the live snapshot. */
export function buildPersisted(
  snapshot: ReadModelSnapshot,
  ignoredInput: ReadonlyMap<string, PersistedIgnored> = new Map(),
): PersistedReadModel {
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
      parserVersion: session.parserVersion,
      summary,
      substantive: session.substantive,
      ...(session.units && session.unitsTruncated ? { unitsTruncated: true } : {}),
      ...(session.units && session.unitsDropped && session.unitsDropped > 0
        ? { unitsDropped: session.unitsDropped }
        : {}),
    };
    discovered.add(session.summary.projectPath);
    if (session.units) units[id] = session.units;
  }
  const ignored: Record<string, PersistedIgnored> = {};
  for (const [id, record] of ignoredInput) {
    if (sessions[id]) continue;
    ignored[id] = {
      key: record.key,
      file: record.file,
      backend: record.backend,
      parserVersion: record.parserVersion,
    };
  }
  return {
    version: READ_MODEL_VERSION,
    builtAt: new Date().toISOString(),
    discoveredPaths: [...discovered],
    sessions,
    units,
    ignored,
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
    recordReadModelWrite(1, Buffer.byteLength(text));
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
