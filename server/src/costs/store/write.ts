/**
 * Fact writes and session rollups.
 *
 * Every fact transaction also fixes the global winners it could have changed.
 * A rollup then reads only winners: an event or cost-state copied by a fork is
 * counted once, in the conversation that owns the winning copy.
 */
import type { DatabaseSync } from 'node:sqlite';
import { canonicalPath } from '../../claude/fsutil.js';
import { SERVER_TIME_ZONE } from '../../time.js';
import {
  costSession,
  modelIsPriced,
  type ConversationRecord,
  type CostedEvent,
  type SessionBucket,
} from '../aggregate.js';
import { isAnthropicModel } from '../tariffs/makers.js';
import { canonicalModelId } from '../tariffs/normalize.js';
import type {
  ConversationFact,
  SessionCostFact,
  SourceBatch,
  SourceFileRef,
  UsageEvent,
  UsageTokens,
} from '../types.js';
import { bumpRollupSeq, fileRow, type DbFileRow } from './schema.js';
import { prepared } from './statements.js';

/** Rows per multi-row insert; keeps every statement far below SQLite's parameter cap. */
const EVENT_INSERT_ROWS = 50;
const COST_STATE_INSERT_ROWS = 100;
const WINNER_INSERT_ROWS = 100;
/** Keys per `IN (...)` lookup. */
const KEY_CHUNK = 500;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function valueRows(rows: number, columns: number): string {
  return Array.from({ length: rows }, () => `(${placeholders(columns)})`).join(', ');
}

function usageTotal(tokens: UsageTokens): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite + tokens.cacheWrite1h;
}

function int(value: boolean | number): number {
  return value ? 1 : 0;
}

function occurredMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* the original error is the useful one */
    }
    throw error;
  }
}

function markDirty(db: DatabaseSync, source: string, conversationId: string, reason: string): void {
  if (!conversationId) return;
  prepared(
    db,
    `INSERT INTO dirty_sessions (source, conversation_id, reasons, version, enqueued_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(source, conversation_id) DO UPDATE SET
       reasons = CASE
         WHEN instr(',' || dirty_sessions.reasons || ',', ',' || excluded.reasons || ',') > 0
           THEN dirty_sessions.reasons
         ELSE dirty_sessions.reasons || ',' || excluded.reasons
       END,
       version = dirty_sessions.version + 1,
       enqueued_at = excluded.enqueued_at`,
  ).run(source, conversationId, reason, new Date().toISOString());
}

/**
 * Invalidate every rollup at once. A pricing or local-zone change is a
 * property of the ledger, not of one session; doing it in one transaction
 * keeps a crash from leaving half the ledger on the old rules.
 */
export function markAllSessionsDirty(db: DatabaseSync, reason: string): void {
  inTransaction(db, () => {
    const rows = prepared(db, 'SELECT source, conversation_id FROM sessions').all() as unknown as {
      source: string;
      conversation_id: string;
    }[];
    for (const row of rows) markDirty(db, row.source, row.conversation_id, reason);
  });
}

function clearDirty(db: DatabaseSync, source: string, conversationId: string, version: number): boolean {
  const result = prepared(
    db,
    'DELETE FROM dirty_sessions WHERE source = ? AND conversation_id = ? AND version = ?',
  ).run(source, conversationId, version);
  return Number(result.changes) > 0;
}

interface DirtyRow {
  source: string;
  conversation_id: string;
  reasons: string;
  version: number;
}

export function dirtySessions(db: DatabaseSync, limit = 500): DirtyRow[] {
  return prepared(
    db,
    'SELECT source, conversation_id, reasons, version FROM dirty_sessions ORDER BY enqueued_at LIMIT ?',
  ).all(limit) as unknown as DirtyRow[];
}

export function dirtyCount(db: DatabaseSync): number {
  return Number((prepared(db, 'SELECT COUNT(*) AS n FROM dirty_sessions').get() as { n: number }).n);
}

function oldEventIds(db: DatabaseSync, source: string, filePath: string): string[] {
  return (
    prepared(db, 'SELECT DISTINCT event_id FROM file_events WHERE source = ? AND path = ? ORDER BY event_id').all(
      source,
      filePath,
    ) as unknown as { event_id: string }[]
  ).map((row) => row.event_id);
}

function oldStartTimes(db: DatabaseSync, source: string, filePath: string): number[] {
  return (
    prepared(db, 'SELECT start_time FROM file_cost_states WHERE source = ? AND path = ? ORDER BY start_time').all(
      source,
      filePath,
    ) as unknown as { start_time: number }[]
  ).map((row) => row.start_time);
}

interface EventWinnerRow {
  conversation_id: string;
  path: string;
  row_index: number;
  tokens_total: number;
  subagent: number;
  mtime_ms: number;
}

interface EventCandidateRow extends EventWinnerRow {
  event_id: string;
}

function byEventStrength(a: EventWinnerRow, b: EventWinnerRow): number {
  return (
    b.tokens_total - a.tokens_total ||
    a.subagent - b.subagent ||
    a.mtime_ms - b.mtime_ms ||
    a.path.localeCompare(b.path) ||
    a.row_index - b.row_index
  );
}

function oldEventOwners(db: DatabaseSync, source: string, ids: readonly string[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const chunk of chunks(ids, KEY_CHUNK)) {
    const rows = prepared(
      db,
      `SELECT event_id, conversation_id FROM event_winners
       WHERE source = ? AND event_id IN (${placeholders(chunk.length)})`,
    ).all(source, ...chunk) as unknown as { event_id: string; conversation_id: string }[];
    for (const row of rows) owners.set(row.event_id, row.conversation_id);
  }
  return owners;
}

function eventCandidates(db: DatabaseSync, source: string, ids: readonly string[]): Map<string, EventWinnerRow[]> {
  const byEvent = new Map<string, EventWinnerRow[]>();
  for (const chunk of chunks(ids, KEY_CHUNK)) {
    const rows = prepared(
      db,
      `SELECT fe.event_id, fe.conversation_id, fe.path, fe.row_index, fe.tokens_total, fe.subagent, f.mtime_ms
       FROM file_events fe INDEXED BY file_events_event
       JOIN files f ON f.source = fe.source AND f.path = fe.path
       WHERE fe.source = ? AND fe.event_id IN (${placeholders(chunk.length)})`,
    ).all(source, ...chunk) as unknown as EventCandidateRow[];
    for (const row of rows) {
      const list = byEvent.get(row.event_id);
      if (list) list.push(row);
      else byEvent.set(row.event_id, [row]);
    }
  }
  return byEvent;
}

function upsertEventWinners(db: DatabaseSync, rows: (string | number)[][]): void {
  for (const chunk of chunks(rows, WINNER_INSERT_ROWS)) {
    prepared(
      db,
      `INSERT INTO event_winners (source, event_id, conversation_id, path, row_index)
       VALUES ${valueRows(chunk.length, 5)}
       ON CONFLICT(source, event_id) DO UPDATE SET
         conversation_id = excluded.conversation_id,
         path = excluded.path,
         row_index = excluded.row_index`,
    ).run(...chunk.flat());
  }
}

function deleteEventWinners(db: DatabaseSync, source: string, ids: readonly string[]): void {
  for (const chunk of chunks(ids, KEY_CHUNK)) {
    prepared(db, `DELETE FROM event_winners WHERE source = ? AND event_id IN (${placeholders(chunk.length)})`).run(
      source,
      ...chunk,
    );
  }
}

/**
 * Recompute the winning copy for every event id the file touched. Candidate
 * rows and previous owners are fetched for the whole file at once: in a cold
 * build there are hundreds of thousands of ids, and three statements per id
 * dominated the write path.
 */
function resolveEventWinners(db: DatabaseSync, source: string, ids: ReadonlySet<string>, dirty: Set<string>): void {
  if (ids.size === 0) return;
  const all = [...ids];
  const before = oldEventOwners(db, source, all);
  const candidates = eventCandidates(db, source, all);
  const upserts: (string | number)[][] = [];
  const removals: string[] = [];
  for (const id of all) {
    const winner = candidates.get(id)?.sort(byEventStrength)[0];
    const owner = before.get(id) ?? null;
    if (!winner) {
      if (owner) {
        removals.push(id);
        dirty.add(owner);
      }
      continue;
    }
    upserts.push([source, id, winner.conversation_id, winner.path, winner.row_index]);
    if (owner !== winner.conversation_id) {
      if (owner) dirty.add(owner);
      dirty.add(winner.conversation_id);
    }
  }
  upsertEventWinners(db, upserts);
  deleteEventWinners(db, source, removals);
}

interface CostStateWinnerRow {
  conversation_id: string;
  path: string;
  total_usd: number;
  models_json: string;
  mtime_ms: number;
}

interface CostStateCandidateRow extends CostStateWinnerRow {
  start_time: number;
}

function byCostStateStrength(a: CostStateWinnerRow, b: CostStateWinnerRow): number {
  return b.total_usd - a.total_usd || a.mtime_ms - b.mtime_ms || a.path.localeCompare(b.path);
}

function oldCostStateOwners(db: DatabaseSync, source: string, starts: readonly number[]): Map<number, string> {
  const owners = new Map<number, string>();
  for (const chunk of chunks(starts, KEY_CHUNK)) {
    const rows = prepared(
      db,
      `SELECT start_time, conversation_id FROM cost_state_winners
       WHERE source = ? AND start_time IN (${placeholders(chunk.length)})`,
    ).all(source, ...chunk) as unknown as { start_time: number; conversation_id: string }[];
    for (const row of rows) owners.set(row.start_time, row.conversation_id);
  }
  return owners;
}

function costStateCandidates(
  db: DatabaseSync,
  source: string,
  starts: readonly number[],
): Map<number, CostStateWinnerRow[]> {
  const byStart = new Map<number, CostStateWinnerRow[]>();
  for (const chunk of chunks(starts, KEY_CHUNK)) {
    const rows = prepared(
      db,
      `SELECT fs.start_time, f.conversation_id, fs.path, fs.total_usd, fs.models_json, f.mtime_ms
       FROM file_cost_states fs INDEXED BY file_cost_states_start
       JOIN files f ON f.source = fs.source AND f.path = fs.path
       WHERE fs.source = ? AND fs.start_time IN (${placeholders(chunk.length)})`,
    ).all(source, ...chunk) as unknown as CostStateCandidateRow[];
    for (const row of rows) {
      const list = byStart.get(row.start_time);
      if (list) list.push(row);
      else byStart.set(row.start_time, [row]);
    }
  }
  return byStart;
}

function upsertCostStateWinners(db: DatabaseSync, rows: (string | number)[][]): void {
  for (const chunk of chunks(rows, WINNER_INSERT_ROWS)) {
    prepared(
      db,
      `INSERT INTO cost_state_winners (source, start_time, conversation_id, path, total_usd, models_json)
       VALUES ${valueRows(chunk.length, 6)}
       ON CONFLICT(source, start_time) DO UPDATE SET
         conversation_id = excluded.conversation_id,
         path = excluded.path,
         total_usd = excluded.total_usd,
         models_json = excluded.models_json`,
    ).run(...chunk.flat());
  }
}

function deleteCostStateWinners(db: DatabaseSync, source: string, starts: readonly number[]): void {
  for (const chunk of chunks(starts, KEY_CHUNK)) {
    prepared(
      db,
      `DELETE FROM cost_state_winners WHERE source = ? AND start_time IN (${placeholders(chunk.length)})`,
    ).run(source, ...chunk);
  }
}

function resolveCostStateWinners(
  db: DatabaseSync,
  source: string,
  starts: ReadonlySet<number>,
  dirty: Set<string>,
): void {
  if (starts.size === 0) return;
  const all = [...starts];
  const before = oldCostStateOwners(db, source, all);
  const candidates = costStateCandidates(db, source, all);
  const upserts: (string | number)[][] = [];
  const removals: number[] = [];
  for (const start of all) {
    const winner = candidates.get(start)?.sort(byCostStateStrength)[0];
    const owner = before.get(start) ?? null;
    if (!winner) {
      if (owner) {
        removals.push(start);
        dirty.add(owner);
      }
      continue;
    }
    upserts.push([source, start, winner.conversation_id, winner.path, winner.total_usd, winner.models_json]);
    if (owner !== winner.conversation_id) {
      if (owner) dirty.add(owner);
      dirty.add(winner.conversation_id);
    }
  }
  upsertCostStateWinners(db, upserts);
  deleteCostStateWinners(db, source, removals);
}

function deleteFileFacts(db: DatabaseSync, source: string, filePath: string): void {
  prepared(db, 'DELETE FROM file_events WHERE source = ? AND path = ?').run(source, filePath);
  prepared(db, 'DELETE FROM file_cost_states WHERE source = ? AND path = ?').run(source, filePath);
  prepared(db, 'DELETE FROM files WHERE source = ? AND path = ?').run(source, filePath);
}

function insertEvents(
  db: DatabaseSync,
  source: string,
  file: SourceFileRef,
  events: UsageEvent[],
  baseRowIndex = 0,
): Set<string> {
  const ids = new Set<string>();
  for (let start = 0; start < events.length; start += EVENT_INSERT_ROWS) {
    const chunk = events.slice(start, start + EVENT_INSERT_ROWS);
    const params: (string | number | null)[] = [];
    chunk.forEach((event, offset) => {
      const rowIndex = baseRowIndex + start + offset;
      params.push(
        source,
        file.path,
        rowIndex,
        event.id,
        event.conversationId,
        event.occurredAt,
        occurredMs(event.occurredAt),
        int(event.user),
        int(event.assistant),
        event.model,
        event.tokens.input,
        event.tokens.output,
        event.tokens.cacheRead,
        event.tokens.cacheWrite,
        event.tokens.cacheWrite1h,
        usageTotal(event.tokens),
        JSON.stringify(event.tools),
        int(event.covered),
        int(event.subagent),
      );
      ids.add(event.id);
    });
    prepared(
      db,
      `INSERT INTO file_events (
         source, path, row_index, event_id, conversation_id, occurred_at, occurred_ms,
         is_user, is_assistant, model, input, output, cache_read, cache_write, cache_write_1h,
         tokens_total, tools_json, covered, subagent
       ) VALUES ${valueRows(chunk.length, 19)}`,
    ).run(...params);
  }
  return ids;
}

function insertCostStates(
  db: DatabaseSync,
  source: string,
  file: SourceFileRef,
  states: SessionCostFact[],
): Set<number> {
  const starts = new Set<number>();
  for (let start = 0; start < states.length; start += COST_STATE_INSERT_ROWS) {
    const chunk = states.slice(start, start + COST_STATE_INSERT_ROWS);
    const params: (string | number)[] = [];
    for (const state of chunk) {
      params.push(source, file.path, state.startTime, state.totalUsd, JSON.stringify(state.models));
      starts.add(state.startTime);
    }
    prepared(
      db,
      `INSERT INTO file_cost_states (source, path, start_time, total_usd, models_json)
       VALUES ${valueRows(chunk.length, 5)}
       ON CONFLICT(source, path, start_time) DO UPDATE SET
         total_usd = excluded.total_usd,
         models_json = excluded.models_json
       WHERE excluded.total_usd >= file_cost_states.total_usd`,
    ).run(...params);
  }
  return starts;
}

interface FileCheckpoint {
  parsedOffset: number;
  prefixHash: string;
  eventCount: number;
  coveredEvents: number;
}

function upsertFile(
  db: DatabaseSync,
  source: string,
  file: SourceFileRef,
  fact: ConversationFact | null,
  parseVersion: number,
  checkpoint: FileCheckpoint,
): void {
  const conversationId = fact?.id ?? file.conversationId ?? '';
  prepared(
    db,
    `INSERT INTO files (
       source, path, conversation_id, mtime_ms, ctime_ms, ino, size, subagent,
       title, project_path, project_dir, first_at, last_at, covered_until,
       has_cost_state, parser_version, parsed_offset, prefix_hash, event_count,
       covered_events, indexed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, path) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       mtime_ms = excluded.mtime_ms,
       ctime_ms = excluded.ctime_ms,
       ino = excluded.ino,
       size = excluded.size,
       subagent = excluded.subagent,
       title = excluded.title,
       project_path = excluded.project_path,
       project_dir = excluded.project_dir,
       first_at = excluded.first_at,
       last_at = excluded.last_at,
       covered_until = excluded.covered_until,
       has_cost_state = excluded.has_cost_state,
       parser_version = excluded.parser_version,
       parsed_offset = excluded.parsed_offset,
       prefix_hash = excluded.prefix_hash,
       event_count = excluded.event_count,
       covered_events = excluded.covered_events,
       indexed_at = excluded.indexed_at`,
  ).run(
    source,
    file.path,
    conversationId,
    Math.round(file.mtimeMs),
    Math.round(file.ctimeMs ?? 0),
    file.ino ?? '',
    file.size,
    int(fact?.subagent ?? false),
    fact?.title ?? '',
    fact?.projectPath ?? null,
    fact?.projectDir ?? '',
    fact?.firstAt ?? null,
    fact?.lastAt ?? null,
    fact?.coveredUntil ?? null,
    int(fact?.hasCostState ?? false),
    parseVersion,
    checkpoint.parsedOffset,
    checkpoint.prefixHash,
    checkpoint.eventCount,
    checkpoint.coveredEvents,
    new Date().toISOString(),
  );
}

/**
 * Replace one file's facts and resolve every winner the replacement touched.
 * Returns the conversations whose rollups are now stale.
 */
function earlierTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

function laterTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/**
 * Merge an appended batch's file facts into the stored ones. A suffix does not
 * see the first user message or the old `cwd`, so an empty or fallback-only
 * fact must not erase what the earlier bytes established.
 */
function mergeConversation(previous: DbFileRow, fact: ConversationFact | null): ConversationFact {
  const title = fact?.titleExplicit && fact.title ? fact.title : previous.title || fact?.title || '';
  return {
    source: previous.source,
    id: previous.conversation_id || fact?.id || '',
    title,
    projectPath:
      fact?.projectRelocated && fact.projectPath
        ? fact.projectPath
        : previous.project_path || fact?.projectPath || null,
    projectDir: previous.project_dir || fact?.projectDir || '',
    firstAt: earlierTimestamp(previous.first_at, fact?.firstAt ?? null),
    lastAt: laterTimestamp(previous.last_at, fact?.lastAt ?? null),
    subagent: Boolean(previous.subagent) || Boolean(fact?.subagent),
    coveredUntil: fact?.hasCostState
      ? laterTimestamp(previous.last_at, fact?.coveredUntil ?? null)
      : previous.covered_until,
    hasCostState: Boolean(previous.has_cost_state) || Boolean(fact?.hasCostState),
    titleExplicit: Boolean(fact?.titleExplicit),
  };
}

function fullCheckpoint(batch: SourceBatch, file: SourceFileRef): FileCheckpoint {
  return {
    parsedOffset: batch.consumedBytes ?? file.size,
    prefixHash: batch.prefixHash ?? '',
    eventCount: batch.events.length,
    coveredEvents: batch.coveredEvents ?? batch.events.filter((event) => event.covered).length,
  };
}

export function applyFileFacts(
  db: DatabaseSync,
  source: string,
  file: SourceFileRef,
  batch: SourceBatch,
  parseVersion: number,
): Set<string> {
  return inTransaction(db, () => {
    const dirty = new Set<string>();
    const previous = fileRow(db, source, file.path);
    const fact = batch.conversations[0] ?? null;
    const conversationId = fact?.id ?? file.conversationId ?? '';
    const oldConversation = previous?.conversation_id ?? '';
    const oldEvents = oldEventIds(db, source, file.path);
    const oldStates = oldStartTimes(db, source, file.path);

    deleteFileFacts(db, source, file.path);
    upsertFile(db, source, file, fact, parseVersion, fullCheckpoint(batch, file));
    const eventIds = insertEvents(db, source, file, batch.events);
    const starts = insertCostStates(db, source, file, batch.sessionCosts);

    for (const id of oldEvents) eventIds.add(id);
    for (const start of oldStates) starts.add(start);
    resolveEventWinners(db, source, eventIds, dirty);
    resolveCostStateWinners(db, source, starts, dirty);

    // A title, coverage or `hasCostState` flip changes the session rollup even
    // when no winner moves. Mark both the old and the new owner.
    if (oldConversation) dirty.add(oldConversation);
    if (conversationId) dirty.add(conversationId);
    for (const id of dirty) markDirty(db, source, id, 'parse');
    return dirty;
  });
}

/**
 * Append facts parsed from the file's unread suffix. Stored rows are kept:
 * deleting them would make the write cost grow with the whole file again.
 */
export function appendFileFacts(
  db: DatabaseSync,
  source: string,
  file: SourceFileRef,
  batch: SourceBatch,
  parseVersion: number,
  eventBase: number,
  pricingVersion: string,
  rollupVersion: number,
): Set<string> {
  return inTransaction(db, () => {
    const previous = fileRow(db, source, file.path);
    if (!previous) throw new Error('cannot append to a file that has no stored facts');
    if (previous.event_count !== eventBase) {
      throw new Error(`append row base ${eventBase} does not match stored ${previous.event_count}`);
    }
    const merged = mergeConversation(previous, batch.conversations[0] ?? null);
    const newIds = new Set(batch.events.map((event) => event.id));
    const additionsOnly =
      batch.events.length > 0 &&
      newIds.size === batch.events.length &&
      batch.events.every((event) => !event.covered) &&
      batch.sessionCosts.length === 0 &&
      (batch.coveredEvents === undefined || batch.coveredEvents <= previous.covered_events) &&
      Boolean(previous.has_cost_state) === merged.hasCostState &&
      merged.id === previous.conversation_id &&
      merged.projectPath === previous.project_path &&
      merged.projectDir === previous.project_dir &&
      !arrivedCoveredByParent(db, source, previous.conversation_id, batch.events) &&
      eventIdsAreNew(db, source, [...newIds]);
    const fastRollup = additionsOnly
      ? appendRollupState(db, source, previous.conversation_id, pricingVersion, rollupVersion, batch.events)
      : null;

    const dirty = new Set<string>();
    const eventIds = insertEvents(db, source, file, batch.events, eventBase);
    const starts = insertCostStates(db, source, file, batch.sessionCosts);
    const coveredEvents = Math.max(previous.covered_events, batch.coveredEvents ?? previous.covered_events);
    if (coveredEvents > previous.covered_events) {
      prepared(
        db,
        `UPDATE file_events SET covered = 1
         WHERE source = ? AND path = ? AND row_index >= ? AND row_index < ?`,
      ).run(source, file.path, previous.covered_events, coveredEvents);
    }

    upsertFile(db, source, file, merged, parseVersion, {
      parsedOffset: batch.consumedBytes ?? previous.parsed_offset,
      prefixHash: batch.prefixHash ?? previous.prefix_hash,
      eventCount: eventBase + batch.events.length,
      coveredEvents,
    });
    resolveEventWinners(db, source, eventIds, dirty);
    resolveCostStateWinners(db, source, starts, dirty);

    if (fastRollup && previous.conversation_id) {
      appendRollup(db, source, previous.conversation_id, batch.events, fastRollup.freeCosts);
      dirty.delete(previous.conversation_id);
    } else {
      if (previous.conversation_id) dirty.add(previous.conversation_id);
      if (merged.id) dirty.add(merged.id);
    }
    for (const id of dirty) markDirty(db, source, id, 'parse');
    return dirty;
  });
}

/** Remove a file that a complete discovery no longer sees. */
export function removeFileFacts(db: DatabaseSync, source: string, filePath: string): Set<string> {
  return inTransaction(db, () => {
    const previous = fileRow(db, source, filePath);
    if (!previous) return new Set<string>();
    const dirty = new Set<string>();
    const oldEvents = oldEventIds(db, source, filePath);
    const oldStates = oldStartTimes(db, source, filePath);
    deleteFileFacts(db, source, filePath);
    resolveEventWinners(db, source, new Set(oldEvents), dirty);
    resolveCostStateWinners(db, source, new Set(oldStates), dirty);
    if (previous.conversation_id) dirty.add(previous.conversation_id);
    for (const id of dirty) markDirty(db, source, id, 'parse');
    return dirty;
  });
}

interface WinnerEventRow {
  event_id: string;
  conversation_id: string;
  path: string;
  row_index: number;
  occurred_at: string | null;
  is_user: number;
  is_assistant: number;
  model: string | null;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
  tools_json: string;
  covered: number;
  subagent: number;
}

interface WinnerCostRow {
  start_time: number;
  total_usd: number;
  models_json: string;
}

function parseTokens(row: {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
}): UsageTokens {
  return {
    input: row.input,
    output: row.output,
    cacheRead: row.cache_read,
    cacheWrite: row.cache_write,
    cacheWrite1h: row.cache_write_1h,
  };
}

function toolsOf(json: string): string[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function modelsOf(json: string): SessionCostFact['models'] {
  try {
    const value = JSON.parse(json) as SessionCostFact['models'];
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function emptyRecord(source: string, conversationId: string): ConversationRecord {
  return {
    source,
    conversationId,
    projectKey: '',
    projectPath: '',
    projectName: '',
    groupKey: '',
    groupPath: '',
    groupName: '',
    configured: false,
    title: '',
    events: [],
    costStates: [],
    hasCostState: false,
    firstAt: null,
    lastAt: null,
    bucketAt: null,
    bucketCover: null,
    coverageUntil: null,
    coverageSeen: false,
  };
}

/**
 * The session title: the newest main file that has one. A subagent file can
 * carry its own prompt as a title, but it must never become the session title,
 * otherwise an append and a full rebuild would disagree.
 */
function sessionTitle(files: readonly DbFileRow[]): string {
  if (files.length === 0) return '';
  const ordered = [...files].sort((a, b) => a.mtime_ms - b.mtime_ms || a.path.localeCompare(b.path));
  const main = ordered.filter((file) => !file.subagent);
  if (main.length === 0) return ordered[0].title;
  let title = '';
  for (const file of main) {
    if (file.title) title = file.title;
  }
  return title;
}

function conversationRecord(
  db: DatabaseSync,
  source: string,
  conversationId: string,
): { record: ConversationRecord; files: DbFileRow[] } {
  const files = prepared(
    db,
    'SELECT * FROM files WHERE source = ? AND conversation_id = ? ORDER BY mtime_ms, path',
  ).all(source, conversationId) as unknown as DbFileRow[];
  if (files.length === 0) return { record: emptyRecord(source, conversationId), files };

  const mainFirst = [...files].sort(
    (a, b) => a.subagent - b.subagent || a.mtime_ms - b.mtime_ms || a.path.localeCompare(b.path),
  );
  const firstMain = mainFirst.find((file) => !file.subagent) ?? null;
  const firstFile = files[0];
  const projectSource = firstMain ?? firstFile;
  const title = sessionTitle(files);
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let hasCostState = false;
  for (const file of files) {
    if (file.first_at && (!firstAt || file.first_at < firstAt)) firstAt = file.first_at;
    if (file.last_at && (!lastAt || file.last_at > lastAt)) lastAt = file.last_at;
    if (file.has_cost_state) hasCostState = true;
  }
  const projectPath = projectSource.project_path
    ? canonicalPath(projectSource.project_path)
    : projectSource.project_dir;
  const record: ConversationRecord = {
    source,
    conversationId,
    projectKey: projectPath,
    projectPath,
    projectName: projectPath,
    groupKey: projectPath,
    groupPath: projectPath,
    groupName: projectPath,
    configured: false,
    title,
    events: [],
    costStates: [],
    hasCostState,
    firstAt,
    lastAt,
    bucketAt: firstFile.covered_until ?? lastAt ?? firstAt,
    bucketCover: firstFile.covered_until ?? null,
    coverageUntil: firstMain?.covered_until ?? null,
    coverageSeen: Boolean(firstMain),
  };

  const winners = prepared(
    db,
    `SELECT w.event_id, w.conversation_id, w.path, w.row_index,
            fe.occurred_at, fe.is_user, fe.is_assistant, fe.model,
            fe.input, fe.output, fe.cache_read, fe.cache_write, fe.cache_write_1h,
            fe.tools_json, fe.covered, fe.subagent
     FROM event_winners w INDEXED BY event_winners_conversation
     JOIN file_events fe ON fe.source = w.source AND fe.path = w.path AND fe.row_index = w.row_index
     WHERE w.source = ? AND w.conversation_id = ?`,
  ).all(source, conversationId) as unknown as WinnerEventRow[];
  const fileOrder = new Map(files.map((file, index) => [file.path, index]));
  const rowOf = new Map(winners.map((row) => [row.event_id, row]));
  const events: UsageEvent[] = winners.map((row) => ({
    id: row.event_id,
    source,
    conversationId,
    occurredAt: row.occurred_at,
    user: Boolean(row.is_user),
    assistant: Boolean(row.is_assistant),
    model: row.model,
    tokens: parseTokens(row),
    tools: toolsOf(row.tools_json),
    covered: Boolean(row.covered),
    subagent: Boolean(row.subagent),
  }));
  events.sort((a, b) => {
    const byTime = (a.occurredAt ?? '').localeCompare(b.occurredAt ?? '');
    if (byTime !== 0) return byTime;
    const left = rowOf.get(a.id);
    const right = rowOf.get(b.id);
    return (
      (fileOrder.get(left?.path ?? '') ?? 0) - (fileOrder.get(right?.path ?? '') ?? 0) ||
      (left?.row_index ?? 0) - (right?.row_index ?? 0)
    );
  });
  if (record.hasCostState && record.coverageUntil) {
    for (const event of events) {
      if (event.subagent && event.occurredAt && event.occurredAt <= record.coverageUntil) event.covered = true;
    }
  }
  record.events = events;

  const states = prepared(
    db,
    `SELECT start_time, total_usd, models_json FROM cost_state_winners
     INDEXED BY cost_state_winners_conversation
     WHERE source = ? AND conversation_id = ? ORDER BY start_time`,
  ).all(source, conversationId) as unknown as WinnerCostRow[];
  record.costStates = states.map((state) => ({
    source,
    conversationId,
    startTime: state.start_time,
    totalUsd: state.total_usd,
    models: modelsOf(state.models_json),
  }));
  return { record, files };
}

interface DayRow {
  day: string;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  itemInput: number;
  itemOutput: number;
  itemCacheRead: number;
  itemCacheWrite: number;
  userMessages: number;
  assistantMessages: number;
  nonUserMessages: number;
  toolCalls: number;
  firstAt: string | null;
  lastAt: string | null;
  firstMs: number | null;
  lastMs: number | null;
  hasUnknown: boolean;
}

interface ModelRow {
  model: string;
  provider: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  messageCount: number;
  priced: boolean;
  source: string;
}

function dayRow(day: string): DayRow {
  return {
    day,
    costUsd: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    itemInput: 0,
    itemOutput: 0,
    itemCacheRead: 0,
    itemCacheWrite: 0,
    userMessages: 0,
    assistantMessages: 0,
    nonUserMessages: 0,
    toolCalls: 0,
    firstAt: null,
    lastAt: null,
    firstMs: null,
    lastMs: null,
    hasUnknown: false,
  };
}

function foldSource(current: string, next: string, bucket: boolean): string {
  if (current === next) return current;
  return bucket && current === 'cost-state' ? 'cost-state' : 'mixed';
}

interface HourRow {
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ZoneRollup {
  days: Map<string, DayRow>;
  tools: Map<string, Map<string, number>>;
  hours: Map<string, HourRow[]>;
  events: { eventId: string; at: number; costUsd: number }[];
}

function hourRow(): HourRow {
  return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function zoneRollup(costed: { items: CostedEvent[]; buckets: SessionBucket[] }): ZoneRollup {
  const days = new Map<string, DayRow>();
  const tools = new Map<string, Map<string, number>>();
  const hours = new Map<string, HourRow[]>();
  const events: ZoneRollup['events'] = [];
  const dayOf = (day: string): DayRow => {
    let row = days.get(day);
    if (!row) {
      row = dayRow(day);
      days.set(day, row);
    }
    return row;
  };

  for (const item of costed.items) {
    if (!Number.isFinite(item.at)) continue;
    events.push({ eventId: item.event.id, at: item.at, costUsd: item.costUsd });
    if (!item.day) continue;
    const row = dayOf(item.day);
    row.costUsd += item.costUsd;
    row.input += item.tokens.input;
    row.output += item.tokens.output;
    row.cacheRead += item.tokens.cacheRead;
    row.cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    row.itemInput += item.tokens.input;
    row.itemOutput += item.tokens.output;
    row.itemCacheRead += item.tokens.cacheRead;
    row.itemCacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    if (item.event.user) row.userMessages += 1;
    else if (item.event.assistant) row.assistantMessages += 1;
    // A synthetic notice is neither user nor assistant: the day point counts
    // it, the session's message totals do not.
    if (!item.event.user) row.nonUserMessages += 1;
    row.toolCalls += item.event.tools.length;
    if (!item.priced && item.event.assistant) row.hasUnknown = true;
    if (item.event.occurredAt) {
      if (!row.firstAt || item.event.occurredAt < row.firstAt) row.firstAt = item.event.occurredAt;
      if (!row.lastAt || item.event.occurredAt > row.lastAt) row.lastAt = item.event.occurredAt;
    }
    const ms = Math.trunc(item.at);
    if (row.firstMs === null || ms < row.firstMs) row.firstMs = ms;
    if (row.lastMs === null || ms > row.lastMs) row.lastMs = ms;
    const hour = hours.get(item.day) ?? Array.from({ length: 24 }, hourRow);
    hour[item.hour].costUsd += item.costUsd;
    hour[item.hour].input += item.tokens.input;
    hour[item.hour].output += item.tokens.output;
    hour[item.hour].cacheRead += item.tokens.cacheRead;
    hour[item.hour].cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    hours.set(item.day, hour);
    for (const tool of item.event.tools) {
      const byTool = tools.get(item.day) ?? new Map<string, number>();
      byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
      tools.set(item.day, byTool);
    }
  }

  for (const bucket of costed.buckets) {
    if (!Number.isFinite(bucket.at) || !bucket.day) continue;
    const row = dayOf(bucket.day);
    row.costUsd += bucket.costUsd;
    row.input += bucket.tokens.input;
    row.output += bucket.tokens.output;
    row.cacheRead += bucket.tokens.cacheRead;
    row.cacheWrite += bucket.tokens.cacheWrite + bucket.tokens.cacheWrite1h;
    if (!bucket.priced) row.hasUnknown = true;
    // Cost-state buckets carry no message time, so they add cost to the hour
    // but no tokens; the day's token totals exclude them for the same reason.
    const hour = hours.get(bucket.day) ?? Array.from({ length: 24 }, hourRow);
    hour[bucket.hour].costUsd += bucket.costUsd;
    hours.set(bucket.day, hour);
  }

  return { days, tools, hours, events };
}

/**
 * Model rows are per day, not per session: the same model can appear on
 * several days with different messages and prices.
 */
function modelRollup(costed: { items: CostedEvent[]; buckets: SessionBucket[] }): Map<string, Map<string, ModelRow>> {
  const perDay = new Map<string, Map<string, ModelRow>>();
  for (const item of costed.items) {
    if (!item.day || !item.event.assistant || !item.model) continue;
    const byModel = perDay.get(item.day) ?? new Map<string, ModelRow>();
    const row = byModel.get(item.model) ?? {
      model: item.model,
      provider: item.provider,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0,
      messageCount: 0,
      priced: true,
      source: item.source,
    };
    row.input += item.tokens.input;
    row.output += item.tokens.output;
    row.cacheRead += item.tokens.cacheRead;
    row.cacheWrite += item.tokens.cacheWrite + item.tokens.cacheWrite1h;
    row.costUsd += item.costUsd;
    row.messageCount += 1;
    row.priced = row.priced && item.priced;
    row.source = foldSource(row.source, item.source, false);
    byModel.set(item.model, row);
    perDay.set(item.day, byModel);
  }
  for (const bucket of costed.buckets) {
    if (!bucket.day) continue;
    const byModel = perDay.get(bucket.day) ?? new Map<string, ModelRow>();
    const row = byModel.get(bucket.model) ?? {
      model: bucket.model,
      provider: bucket.provider,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0,
      messageCount: 0,
      priced: true,
      source: 'cost-state',
    };
    row.priced = row.priced && bucket.priced;
    row.input += bucket.tokens.input;
    row.output += bucket.tokens.output;
    row.cacheRead += bucket.tokens.cacheRead;
    row.cacheWrite += bucket.tokens.cacheWrite + bucket.tokens.cacheWrite1h;
    row.costUsd += bucket.costUsd;
    row.source = foldSource(row.source, 'cost-state', true);
    byModel.set(bucket.model, row);
    perDay.set(bucket.day, byModel);
  }
  return perDay;
}

const ZONES: { key: string; timeZone: string }[] = [
  { key: 'local', timeZone: SERVER_TIME_ZONE },
  { key: 'utc', timeZone: 'UTC' },
];

function deleteRollups(db: DatabaseSync, source: string, conversationId: string): void {
  for (const table of ['session_day', 'session_day_model', 'session_day_tool', 'session_hour'] as const) {
    prepared(db, `DELETE FROM ${table} INDEXED BY ${table}_by_session WHERE source = ? AND conversation_id = ?`).run(
      source,
      conversationId,
    );
  }
  prepared(
    db,
    'DELETE FROM session_events INDEXED BY session_events_conversation WHERE source = ? AND conversation_id = ?',
  ).run(source, conversationId);
}

/**
 * Rebuild one session's rollups from winners and clear its dirty mark. The
 * caller passes the dirty version it read; a concurrent mark bumps the version
 * and leaves the session queued.
 */
export function rollupSession(
  db: DatabaseSync,
  source: string,
  conversationId: string,
  dirtyVersion: number,
  pricingVersion: string,
  rollupVersion: number,
): boolean {
  return inTransaction(db, () => {
    const { record, files } = conversationRecord(db, source, conversationId);
    deleteRollups(db, source, conversationId);
    if (files.length === 0) {
      prepared(db, 'DELETE FROM sessions WHERE source = ? AND conversation_id = ?').run(source, conversationId);
      prepared(db, 'DELETE FROM dirty_sessions WHERE source = ? AND conversation_id = ? AND version = ?').run(
        source,
        conversationId,
        dirtyVersion,
      );
      bumpRollupSeq(db);
      return true;
    }

    const insertDay = prepared(
      db,
      `INSERT INTO session_day (
         zone, day, source, conversation_id, cost_usd,
         input, output, cache_read, cache_write, cache_write_1h,
         item_input, item_output, item_cache_read, item_cache_write, item_cache_write_1h,
         user_messages, assistant_messages, non_user_messages, tool_calls,
         first_at, last_at, first_ms, last_ms, has_unknown
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertModel = prepared(
      db,
      `INSERT INTO session_day_model (
         zone, day, source, conversation_id, model, provider,
         input, output, cache_read, cache_write, cache_write_1h,
         cost_usd, message_count, priced, source_kind
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    );
    const insertTool = prepared(
      db,
      `INSERT INTO session_day_tool (zone, day, source, conversation_id, tool, calls)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertHour = prepared(
      db,
      `INSERT INTO session_hour (
         zone, day, hour, source, conversation_id, cost_usd,
         input, output, cache_read, cache_write
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let itemFirst: number | null = null;
    let itemLast: number | null = null;
    let eventRows: ZoneRollup['events'] = [];

    for (const zone of ZONES) {
      const costed = costSession(record, zone.timeZone);
      const rollup = zoneRollup(costed);
      if (zone.key === 'local') {
        eventRows = rollup.events;
        for (const item of costed.items) {
          if (!item.day || !Number.isFinite(item.at)) continue;
          const ms = Math.trunc(item.at);
          if (itemFirst === null || ms < itemFirst) itemFirst = ms;
          if (itemLast === null || ms > itemLast) itemLast = ms;
        }
      }
      for (const row of rollup.days.values()) {
        insertDay.run(
          zone.key,
          row.day,
          source,
          conversationId,
          row.costUsd,
          row.input,
          row.output,
          row.cacheRead,
          row.cacheWrite,
          row.itemInput,
          row.itemOutput,
          row.itemCacheRead,
          row.itemCacheWrite,
          row.userMessages,
          row.assistantMessages,
          row.nonUserMessages,
          row.toolCalls,
          row.firstAt,
          row.lastAt,
          row.firstMs,
          row.lastMs,
          int(row.hasUnknown),
        );
      }
      for (const [day, byTool] of rollup.tools) {
        for (const [tool, calls] of byTool) insertTool.run(zone.key, day, source, conversationId, tool, calls);
      }
      for (const [day, hours] of rollup.hours) {
        for (let hour = 0; hour < 24; hour += 1) {
          const row = hours[hour];
          if (row.costUsd === 0 && row.input === 0 && row.output === 0 && row.cacheRead === 0 && row.cacheWrite === 0)
            continue;
          insertHour.run(
            zone.key,
            day,
            hour,
            source,
            conversationId,
            row.costUsd,
            row.input,
            row.output,
            row.cacheRead,
            row.cacheWrite,
          );
        }
      }

      const perDay = modelRollup(costed);
      for (const [day, byModel] of perDay) {
        for (const row of byModel.values()) {
          insertModel.run(
            zone.key,
            day,
            source,
            conversationId,
            row.model,
            row.provider ?? '',
            row.input,
            row.output,
            row.cacheRead,
            row.cacheWrite,
            row.costUsd,
            row.messageCount,
            int(row.priced),
            row.source,
          );
        }
      }
    }

    const insertEvent = prepared(
      db,
      `INSERT OR REPLACE INTO session_events (source, event_id, conversation_id, at_ms, cost_usd)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const row of eventRows) {
      insertEvent.run(source, row.eventId, conversationId, Math.trunc(row.at), row.costUsd);
    }

    prepared(
      db,
      `INSERT INTO sessions (
         source, conversation_id, project_key, title, item_first_ms, item_last_ms,
         pricing_version, rollup_version, computed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, conversation_id) DO UPDATE SET
         project_key = excluded.project_key,
         title = excluded.title,
         item_first_ms = excluded.item_first_ms,
         item_last_ms = excluded.item_last_ms,
         pricing_version = excluded.pricing_version,
         rollup_version = excluded.rollup_version,
         computed_at = excluded.computed_at`,
    ).run(
      source,
      conversationId,
      record.projectKey,
      record.title,
      itemFirst,
      itemLast,
      pricingVersion,
      rollupVersion,
      new Date().toISOString(),
    );

    clearDirty(db, source, conversationId, dirtyVersion);
    bumpRollupSeq(db);
    return true;
  });
}

/** True when none of these event ids already has a row anywhere. */
function eventIdsAreNew(db: DatabaseSync, source: string, ids: readonly string[]): boolean {
  if (ids.length === 0) return false;
  for (const chunk of chunks(ids, KEY_CHUNK)) {
    const row = prepared(
      db,
      `SELECT 1 AS found FROM file_events
       WHERE source = ? AND event_id IN (${placeholders(chunk.length)}) LIMIT 1`,
    ).get(source, ...chunk) as { found?: number } | undefined;
    if (row) return false;
  }
  return true;
}

/**
 * A subagent row can arrive after the parent's last cost-state. The full
 * rollup marks such a row `covered` from the parent's `coveredUntil`; the
 * append path has no cost-state of its own and would price it as in-flight.
 * Detect the case and let the session take the full rebuild instead.
 */
function arrivedCoveredByParent(
  db: DatabaseSync,
  source: string,
  conversationId: string,
  events: UsageEvent[],
): boolean {
  if (!events.some((event) => event.subagent && event.occurredAt)) return false;
  const parent = prepared(
    db,
    `SELECT covered_until FROM files
     WHERE source = ? AND conversation_id = ? AND subagent = 0
     ORDER BY mtime_ms, path LIMIT 1`,
  ).get(source, conversationId) as { covered_until?: string | null } | undefined;
  const coveredUntil = parent?.covered_until;
  if (!coveredUntil) return false;
  const hasCostState = prepared(
    db,
    'SELECT 1 AS found FROM files WHERE source = ? AND conversation_id = ? AND has_cost_state = 1 LIMIT 1',
  ).get(source, conversationId) as { found?: number } | undefined;
  if (!hasCostState) return false;
  return events.some((event) => event.subagent && event.occurredAt !== null && event.occurredAt <= coveredUntil);
}

interface AppendStateModel {
  reportedUsd: number;
  tokens: number;
  entries: number;
  zeroEntries: number;
}

/**
 * The cost-state side of the append guard, aggregated the way `costSession`
 * does before it applies the table. Only the winning facts matter: a session
 * with no cost-state needs none of this.
 */
function appendStateModels(
  db: DatabaseSync,
  source: string,
  conversationId: string,
): { present: boolean; models: Map<string, AppendStateModel> } {
  const rows = prepared(db, 'SELECT models_json FROM cost_state_winners WHERE source = ? AND conversation_id = ?').all(
    source,
    conversationId,
  ) as unknown as { models_json: string }[];
  const models = new Map<string, AppendStateModel>();
  for (const row of rows) {
    for (const [raw, entry] of Object.entries(modelsOf(row.models_json))) {
      const key = canonicalModelId(raw) ?? raw;
      const current = models.get(key) ?? { reportedUsd: 0, tokens: 0, entries: 0, zeroEntries: 0 };
      current.reportedUsd += entry.reportedUsd;
      current.tokens += usageTotal(entry.tokens);
      current.entries += 1;
      if (entry.reportedUsd === 0) current.zeroEntries += 1;
      models.set(key, current);
    }
  }
  return { present: rows.length > 0, models };
}

/**
 * The full rollup prices an in-flight row differently from the table when its
 * model already has a cost-state: a zero budget keeps the row free, and a
 * provider rate the table cannot resolve is blended from the state budget.
 * Reimplementing those rules here would drift; send the session through the
 * full rollup instead.
 */
function appendMustRebuild(models: Map<string, AppendStateModel>, events: UsageEvent[]): boolean {
  for (const event of events) {
    if (!event.assistant || !event.model) continue;
    const key = canonicalModelId(event.model) ?? event.model;
    const state = models.get(key);
    if (!state || state.tokens <= 0) continue;
    const at = event.occurredAt ? Date.parse(event.occurredAt) : Number.NaN;
    const priced = modelIsPriced(event.model, event.tokens, at);
    if (isAnthropicModel(key)) {
      // A zero Anthropic budget is the provider saying this model was free;
      // an unpriceable model with a budget uses the blended rate.
      if (state.reportedUsd <= 0 || !priced) return true;
    } else {
      // Claude Code's zero entries mean free. An unpriceable model with a
      // recorded rate is the conservative case: the full path may blend it or
      // leave it unpriced, so do not guess here.
      if (state.entries > 0 && state.zeroEntries === state.entries) return true;
      if (!priced && state.reportedUsd > 0) return true;
    }
  }
  return false;
}

interface AppendRollupState {
  /** A cost-state of zero means the provider billed nothing; new rows stay free. */
  freeCosts: boolean;
}

/**
 * The fast append path is only valid when the stored rollup is current and the
 * new rows are additions after the last cost-state. Any pricing pass, pending
 * rollup, coverage change or cost-state pricing rule falls back to the full
 * rebuild.
 */
function appendRollupState(
  db: DatabaseSync,
  source: string,
  conversationId: string,
  pricingVersion: string,
  rollupVersion: number,
  events: UsageEvent[],
): AppendRollupState | null {
  const session = prepared(
    db,
    'SELECT pricing_version, rollup_version FROM sessions WHERE source = ? AND conversation_id = ?',
  ).get(source, conversationId) as { pricing_version?: string; rollup_version?: number } | undefined;
  if (!session || session.pricing_version !== pricingVersion || session.rollup_version !== rollupVersion) {
    return null;
  }
  const pending = prepared(
    db,
    'SELECT 1 AS pending FROM dirty_sessions WHERE source = ? AND conversation_id = ? LIMIT 1',
  ).get(source, conversationId) as { pending?: number } | undefined;
  if (pending) return null;
  const state = appendStateModels(db, source, conversationId);
  if (appendMustRebuild(state.models, events)) return null;
  const total = prepared(
    db,
    `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM session_day
     WHERE zone = 'local' AND source = ? AND conversation_id = ?`,
  ).get(source, conversationId) as { total?: number } | undefined;
  if (!state.present || Number(total?.total ?? 0) > 0) return { freeCosts: false };
  // A zero session total is only "free" when no unpriced model is hiding in
  // the rollup. A cost-state whose buckets have no day writes no model rows at
  // all; without that view the two cases are indistinguishable, so rebuild.
  const models = prepared(
    db,
    `SELECT priced FROM session_day_model
     WHERE zone = 'local' AND source = ? AND conversation_id = ?`,
  ).all(source, conversationId) as unknown as { priced: number }[];
  if (models.length === 0) return null;
  return { freeCosts: models.every((row) => Boolean(row.priced)) };
}

/**
 * Merge a batch of in-flight events into the existing rollups. This is the
 * append counterpart of `rollupSession`: it touches only the days, models,
 * tools and hours the new rows belong to instead of re-reading the session.
 */
function appendRollup(
  db: DatabaseSync,
  source: string,
  conversationId: string,
  events: UsageEvent[],
  freeCosts: boolean,
): void {
  const files = prepared(db, 'SELECT * FROM files WHERE source = ? AND conversation_id = ?').all(
    source,
    conversationId,
  ) as unknown as DbFileRow[];
  // `upsertFile` has already stored this append, so the derived title matches
  // what a full rebuild would write.
  const title = sessionTitle(files);
  const mini = emptyRecord(source, conversationId);
  mini.events = events;
  mini.title = title;

  const mergeDay = prepared(
    db,
    `INSERT INTO session_day (
       zone, day, source, conversation_id, cost_usd,
       input, output, cache_read, cache_write, cache_write_1h,
       item_input, item_output, item_cache_read, item_cache_write, item_cache_write_1h,
       user_messages, assistant_messages, non_user_messages, tool_calls,
       first_at, last_at, first_ms, last_ms, has_unknown
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(zone, day, source, conversation_id) DO UPDATE SET
       cost_usd = session_day.cost_usd + excluded.cost_usd,
       input = session_day.input + excluded.input,
       output = session_day.output + excluded.output,
       cache_read = session_day.cache_read + excluded.cache_read,
       cache_write = session_day.cache_write + excluded.cache_write,
       cache_write_1h = session_day.cache_write_1h + excluded.cache_write_1h,
       item_input = session_day.item_input + excluded.item_input,
       item_output = session_day.item_output + excluded.item_output,
       item_cache_read = session_day.item_cache_read + excluded.item_cache_read,
       item_cache_write = session_day.item_cache_write + excluded.item_cache_write,
       item_cache_write_1h = session_day.item_cache_write_1h + excluded.item_cache_write_1h,
       user_messages = session_day.user_messages + excluded.user_messages,
       assistant_messages = session_day.assistant_messages + excluded.assistant_messages,
       non_user_messages = session_day.non_user_messages + excluded.non_user_messages,
       tool_calls = session_day.tool_calls + excluded.tool_calls,
       first_at = CASE
         WHEN session_day.first_at IS NULL THEN excluded.first_at
         WHEN excluded.first_at IS NULL THEN session_day.first_at
         WHEN excluded.first_at < session_day.first_at THEN excluded.first_at
         ELSE session_day.first_at END,
       last_at = CASE
         WHEN session_day.last_at IS NULL THEN excluded.last_at
         WHEN excluded.last_at IS NULL THEN session_day.last_at
         WHEN excluded.last_at > session_day.last_at THEN excluded.last_at
         ELSE session_day.last_at END,
       first_ms = CASE
         WHEN session_day.first_ms IS NULL THEN excluded.first_ms
         WHEN excluded.first_ms IS NULL THEN session_day.first_ms
         WHEN excluded.first_ms < session_day.first_ms THEN excluded.first_ms
         ELSE session_day.first_ms END,
       last_ms = CASE
         WHEN session_day.last_ms IS NULL THEN excluded.last_ms
         WHEN excluded.last_ms IS NULL THEN session_day.last_ms
         WHEN excluded.last_ms > session_day.last_ms THEN excluded.last_ms
         ELSE session_day.last_ms END,
       has_unknown = MAX(session_day.has_unknown, excluded.has_unknown)`,
  );
  const mergeModel = prepared(
    db,
    `INSERT INTO session_day_model (
       zone, day, source, conversation_id, model, provider,
       input, output, cache_read, cache_write, cache_write_1h,
       cost_usd, message_count, priced, source_kind
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT(zone, day, source, conversation_id, model) DO UPDATE SET
       provider = CASE
         WHEN session_day_model.provider = '' THEN excluded.provider
         ELSE session_day_model.provider END,
       input = session_day_model.input + excluded.input,
       output = session_day_model.output + excluded.output,
       cache_read = session_day_model.cache_read + excluded.cache_read,
       cache_write = session_day_model.cache_write + excluded.cache_write,
       cost_usd = session_day_model.cost_usd + excluded.cost_usd,
       message_count = session_day_model.message_count + excluded.message_count,
       priced = MIN(session_day_model.priced, excluded.priced),
       source_kind = CASE
         WHEN session_day_model.source_kind = excluded.source_kind THEN session_day_model.source_kind
         ELSE 'mixed' END`,
  );
  const mergeTool = prepared(
    db,
    `INSERT INTO session_day_tool (zone, day, source, conversation_id, tool, calls)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(zone, day, source, conversation_id, tool) DO UPDATE SET
       calls = session_day_tool.calls + excluded.calls`,
  );
  const mergeHour = prepared(
    db,
    `INSERT INTO session_hour (
       zone, day, hour, source, conversation_id, cost_usd,
       input, output, cache_read, cache_write
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(zone, day, hour, source, conversation_id) DO UPDATE SET
       cost_usd = session_hour.cost_usd + excluded.cost_usd,
       input = session_hour.input + excluded.input,
       output = session_hour.output + excluded.output,
       cache_read = session_hour.cache_read + excluded.cache_read,
       cache_write = session_hour.cache_write + excluded.cache_write`,
  );

  let itemFirst: number | null = null;
  let itemLast: number | null = null;
  let eventRows: ZoneRollup['events'] = [];
  for (const zone of ZONES) {
    const costed = costSession(mini, zone.timeZone);
    if (freeCosts) {
      for (const item of costed.items) {
        if (!item.event.assistant) continue;
        item.costUsd = 0;
        item.priced = true;
        item.source = 'cost-state';
      }
    }
    const rollup = zoneRollup(costed);
    if (zone.key === 'local') {
      eventRows = rollup.events;
      for (const item of costed.items) {
        if (!item.day || !Number.isFinite(item.at)) continue;
        const ms = Math.trunc(item.at);
        if (itemFirst === null || ms < itemFirst) itemFirst = ms;
        if (itemLast === null || ms > itemLast) itemLast = ms;
      }
    }
    for (const row of rollup.days.values()) {
      mergeDay.run(
        zone.key,
        row.day,
        source,
        conversationId,
        row.costUsd,
        row.input,
        row.output,
        row.cacheRead,
        row.cacheWrite,
        0,
        row.itemInput,
        row.itemOutput,
        row.itemCacheRead,
        row.itemCacheWrite,
        0,
        row.userMessages,
        row.assistantMessages,
        row.nonUserMessages,
        row.toolCalls,
        row.firstAt,
        row.lastAt,
        row.firstMs,
        row.lastMs,
        int(row.hasUnknown),
      );
    }
    for (const [day, byTool] of rollup.tools) {
      for (const [tool, calls] of byTool) mergeTool.run(zone.key, day, source, conversationId, tool, calls);
    }
    for (const [day, hours] of rollup.hours) {
      for (let hour = 0; hour < 24; hour += 1) {
        const row = hours[hour];
        if (row.costUsd === 0 && row.input === 0 && row.output === 0 && row.cacheRead === 0 && row.cacheWrite === 0)
          continue;
        mergeHour.run(
          zone.key,
          day,
          hour,
          source,
          conversationId,
          row.costUsd,
          row.input,
          row.output,
          row.cacheRead,
          row.cacheWrite,
        );
      }
    }
    for (const [day, byModel] of modelRollup(costed)) {
      for (const row of byModel.values()) {
        mergeModel.run(
          zone.key,
          day,
          source,
          conversationId,
          row.model,
          row.provider ?? '',
          row.input,
          row.output,
          row.cacheRead,
          row.cacheWrite,
          row.costUsd,
          row.messageCount,
          int(row.priced),
          row.source,
        );
      }
    }
  }

  const insertEvent = prepared(
    db,
    `INSERT OR REPLACE INTO session_events (source, event_id, conversation_id, at_ms, cost_usd)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const row of eventRows) {
    insertEvent.run(source, row.eventId, conversationId, Math.trunc(row.at), row.costUsd);
  }

  prepared(
    db,
    `UPDATE sessions SET
       title = ?,
       item_first_ms = CASE
         WHEN item_first_ms IS NULL THEN ?
         WHEN ? IS NULL THEN item_first_ms
         WHEN ? < item_first_ms THEN ?
         ELSE item_first_ms END,
       item_last_ms = CASE
         WHEN item_last_ms IS NULL THEN ?
         WHEN ? IS NULL THEN item_last_ms
         WHEN ? > item_last_ms THEN ?
         ELSE item_last_ms END,
       computed_at = ?
     WHERE source = ? AND conversation_id = ?`,
  ).run(
    title,
    itemFirst,
    itemFirst,
    itemFirst,
    itemFirst,
    itemLast,
    itemLast,
    itemLast,
    itemLast,
    new Date().toISOString(),
    source,
    conversationId,
  );
  bumpRollupSeq(db);
}

/** Count of files whose mtime can still contain rows of the given period. */
export function countIndexedFiles(db: DatabaseSync, floorMs: number | null, source?: string): number {
  const row =
    floorMs === null
      ? source === undefined
        ? (prepared(db, 'SELECT COUNT(*) AS n FROM files').get() as { n: number })
        : (prepared(db, 'SELECT COUNT(*) AS n FROM files WHERE source = ?').get(source) as { n: number })
      : source === undefined
        ? (prepared(db, 'SELECT COUNT(*) AS n FROM files WHERE mtime_ms >= ?').get(floorMs) as { n: number })
        : (prepared(db, 'SELECT COUNT(*) AS n FROM files WHERE mtime_ms >= ? AND source = ?').get(floorMs, source) as {
            n: number;
          });
  return Number(row?.n ?? 0);
}
