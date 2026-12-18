/**
 * Read-only summary queries over the materialized rollups.
 *
 * The request path never looks at `file_events` or a transcript. It reads
 * session metadata and the day/model/tool/hour tables, then folds them with the
 * same `summarizeAggregates` the in-memory reference implementation uses.
 */
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { CostPeriodKind, CostSessionSort, CostSortOrder, CostSummary } from '@hermit/protocol';
import { listProjects } from '../../read-model/model.js';
import { canonicalPath } from '../../claude/fsutil.js';
import { worktrees } from '../../claude/worktree-root.js';
import { addDays, dayKey, daysBetween, resolveTimeZone, SERVER_TIME_ZONE } from '../../time.js';
import {
  costSummaryContext,
  makePeriod,
  periodBounds,
  pickSessionModel,
  summarizeAggregates,
  type SessionAggregate,
  type SessionDayAggregate,
  type SessionModelAggregate,
} from '../aggregate.js';
import type { AppConfig } from '../../config.js';
import type { ProjectGroupIndex } from '../../claude/project-merge.js';
import type { DatabaseSync } from 'node:sqlite';
import type { CostCoverage, CostHourlyTokens, CostSourceInfo } from '@hermit/protocol';
import { countIndexedFiles } from './write.js';

const WINDOW_MS = 5 * 3_600_000;
const WINDOW_QUERY_MS = 70 * 3_600_000;
/** Query bounds: page size, day span and the recent event window. */
export const COST_SUMMARY_LIMIT_MAX = 500;
export const COST_QUERY_DAY_SPAN_MAX = 7_300;
export const COST_QUERY_WINDOW_MAX_MS = WINDOW_QUERY_MS;

export interface CostQueryStats {
  queries: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastWindowRows: number;
  maxWindowRows: number;
}

const queryStats: CostQueryStats = {
  queries: 0,
  totalMs: 0,
  maxMs: 0,
  lastMs: 0,
  lastWindowRows: 0,
  maxWindowRows: 0,
};

/** Aggregate query timings and recent-window row counts for diagnostics/perf. */
export function costQueryStats(): CostQueryStats {
  return { ...queryStats };
}

export function __resetCostQueryStatsForTests(): void {
  queryStats.queries = 0;
  queryStats.totalMs = 0;
  queryStats.maxMs = 0;
  queryStats.lastMs = 0;
  queryStats.lastWindowRows = 0;
  queryStats.maxWindowRows = 0;
}

interface StoreQuery {
  kind: CostPeriodKind;
  customStart?: string;
  customEnd?: string;
  timeZone?: string;
  projectPath?: string;
  /** Runtime id; only that source's sessions, files and totals are read. */
  source?: string;
  limit?: number;
  offset?: number;
  sessionSort?: CostSessionSort;
  sessionOrder?: CostSortOrder;
  coverage: CostCoverage;
  /** Per-runtime labels and coverage from the indexer status. */
  sourceInfo?: CostSourceInfo[];
}

interface SessionRow {
  source: string;
  conversation_id: string;
  project_key: string;
  title: string;
  item_first_ms: number | null;
  item_last_ms: number | null;
}

interface DayDbRow {
  zone: string;
  day: string;
  source: string;
  conversation_id: string;
  cost_usd: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
  item_input: number;
  item_output: number;
  item_cache_read: number;
  item_cache_write: number;
  item_cache_write_1h: number;
  user_messages: number;
  assistant_messages: number;
  non_user_messages: number;
  tool_calls: number;
  first_at: string | null;
  last_at: string | null;
  has_unknown: number;
}

interface ModelDbRow {
  zone: string;
  day: string;
  source: string;
  conversation_id: string;
  model: string;
  provider: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h: number;
  cost_usd: number;
  message_count: number;
  priced: number;
  source_kind: string;
}

interface ToolDbRow {
  zone: string;
  day: string;
  source: string;
  conversation_id: string;
  tool: string;
  calls: number;
}

interface HourDbRow {
  zone: string;
  day: string;
  hour: number;
  source: string;
  conversation_id: string;
  cost_usd: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

interface WindowDbRow {
  source: string;
  conversation_id: string;
  at_ms: number;
  cost_usd: number;
}

function conversationKey(source: string, id: string): string {
  return `${source}\u0000${id}`;
}

function rawZone(query: StoreQuery): { key: 'local' | 'utc'; timeZone: string } {
  const resolved = resolveTimeZone(query.timeZone);
  if (resolved === 'UTC' || resolved === 'Etc/UTC') return { key: 'utc', timeZone: 'UTC' };
  if (resolved === SERVER_TIME_ZONE) return { key: 'local', timeZone: SERVER_TIME_ZONE };
  throw new Error(`costs unsupported time zone: ${resolved}`);
}

function naming(
  config: AppConfig,
  groups: ProjectGroupIndex,
): {
  configuredRoots: Set<string>;
  labelOf: (projectPath: string) => string;
  labelGroup: (groupKey: string, groupPath: string) => string;
} {
  const configuredByPath = new Map<string, string>();
  for (const project of config.projects) {
    const canonical = canonicalPath(project.path);
    const groupKey = groups.groupOfCanonical(canonical);
    const worktree = worktrees.rootOfCanonical(canonical) !== canonical;
    const source = groups.sourceCanonicals.has(canonical) && groupKey !== canonical;
    const name = project.name || path.basename(project.path);
    if (!configuredByPath.has(canonical)) configuredByPath.set(canonical, name);
    if (!source && !worktree) configuredByPath.set(groupKey, name);
  }
  const configuredRoots = new Set(listProjects(config).map((project) => canonicalPath(project.path)));
  return {
    configuredRoots,
    labelOf: (projectPath) => configuredByPath.get(projectPath) ?? (path.basename(projectPath) || projectPath),
    // The group row is keyed by the merge target, but displayed with the
    // target's spelling for the filter; look up the configured name by the
    // key, exactly like the reference aggregation.
    labelGroup: (groupKey, groupPath) => configuredByPath.get(groupKey) ?? (path.basename(groupPath) || groupPath),
  };
}

interface DayHours {
  cost: number[];
  tokens: CostHourlyTokens;
}

function emptyHourTokens(): CostHourlyTokens {
  return {
    input: Array.from({ length: 24 }, () => 0),
    output: Array.from({ length: 24 }, () => 0),
    cacheRead: Array.from({ length: 24 }, () => 0),
    cacheWrite: Array.from({ length: 24 }, () => 0),
  };
}

function hoursFor(rows: HourDbRow[]): Map<string, DayHours> {
  const byDay = new Map<string, DayHours>();
  for (const row of rows) {
    let hours = byDay.get(row.day);
    if (!hours) {
      hours = { cost: Array.from({ length: 24 }, () => 0), tokens: emptyHourTokens() };
      byDay.set(row.day, hours);
    }
    hours.cost[row.hour] += row.cost_usd;
    hours.tokens.input[row.hour] += row.input;
    hours.tokens.output[row.hour] += row.output;
    hours.tokens.cacheRead[row.hour] += row.cache_read;
    hours.tokens.cacheWrite[row.hour] += row.cache_write;
  }
  return byDay;
}

function foldModelRows(rows: ModelDbRow[]): SessionModelAggregate[] {
  const models = new Map<string, SessionModelAggregate>();
  for (const row of rows) {
    let model = models.get(row.model);
    if (!model) {
      model = {
        model: row.model,
        provider: row.provider || null,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
        messageCount: 0,
        priced: true,
        source: row.source_kind as SessionModelAggregate['source'],
      };
      models.set(row.model, model);
    }
    model.input += row.input;
    model.output += row.output;
    model.cacheRead += row.cache_read;
    model.cacheWrite += row.cache_write + row.cache_write_1h;
    model.costUsd += row.cost_usd;
    model.messageCount += row.message_count;
    if (!row.priced) model.priced = false;
    if (model.source !== row.source_kind) model.source = 'mixed';
  }
  return [...models.values()];
}

function sessionModelOf(models: SessionModelAggregate[]): string | null {
  const totals = new Map<string, number>();
  for (const model of models) {
    totals.set(model.model, model.input + model.output + model.cacheRead + model.cacheWrite);
  }
  return pickSessionModel(totals);
}

function aggregatesFromRows(
  sessions: SessionRow[],
  dayRows: DayDbRow[],
  modelRows: ModelDbRow[],
  toolRows: ToolDbRow[],
  hourRows: HourDbRow[],
  groups: ProjectGroupIndex,
  config: AppConfig,
  allowed: Set<string> | null,
): SessionAggregate[] {
  const { configuredRoots, labelOf, labelGroup } = naming(config, groups);
  const bySession = new Map<string, DayDbRow[]>();
  const modelsBySession = new Map<string, ModelDbRow[]>();
  const toolsBySession = new Map<string, ToolDbRow[]>();
  const hoursBySession = new Map<string, HourDbRow[]>();
  const keep = (source: string, conversationId: string): boolean =>
    allowed === null || allowed.has(conversationKey(source, conversationId));

  for (const row of dayRows) {
    if (!keep(row.source, row.conversation_id)) continue;
    const key = conversationKey(row.source, row.conversation_id);
    const list = bySession.get(key);
    if (list) list.push(row);
    else bySession.set(key, [row]);
  }
  for (const row of modelRows) {
    if (!keep(row.source, row.conversation_id)) continue;
    const key = conversationKey(row.source, row.conversation_id);
    const list = modelsBySession.get(key);
    if (list) list.push(row);
    else modelsBySession.set(key, [row]);
  }
  for (const row of toolRows) {
    if (!keep(row.source, row.conversation_id)) continue;
    const key = conversationKey(row.source, row.conversation_id);
    const list = toolsBySession.get(key);
    if (list) list.push(row);
    else toolsBySession.set(key, [row]);
  }
  for (const row of hourRows) {
    if (!keep(row.source, row.conversation_id)) continue;
    const key = conversationKey(row.source, row.conversation_id);
    const list = hoursBySession.get(key);
    if (list) list.push(row);
    else hoursBySession.set(key, [row]);
  }

  const out: SessionAggregate[] = [];
  for (const session of sessions) {
    if (!keep(session.source, session.conversation_id)) continue;
    const key = conversationKey(session.source, session.conversation_id);
    const days = bySession.get(key);
    if (!days || days.length === 0) continue;
    const projectPath = session.project_key;
    const groupKey = groups.groupOfCanonical(canonicalPath(projectPath));
    const groupPath = groups.spellingOfCanonical(groupKey) ?? groupKey;
    const projectName = labelOf(canonicalPath(projectPath));
    const groupName = labelGroup(groupKey, groupPath);
    const aggregate: SessionAggregate = {
      source: session.source,
      conversationId: session.conversation_id,
      projectPath,
      projectName,
      groupKey,
      groupPath,
      groupName,
      configured: configuredRoots.has(groupKey),
      title: session.title,
      costUsd: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      messageCount: 0,
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
      firstAt: null,
      lastAt: null,
      hasUnknown: false,
      unpricedModels: [],
      sessionModel: null,
      days: new Map<string, SessionDayAggregate>(),
      models: [],
      tools: new Map<string, number>(),
    };
    const hours = hoursFor(hoursBySession.get(key) ?? []);
    for (const row of days) {
      const dayHours = hours.get(row.day);
      aggregate.costUsd += row.cost_usd;
      aggregate.input += row.input;
      aggregate.output += row.output;
      aggregate.cacheRead += row.cache_read;
      aggregate.cacheWrite += row.cache_write + row.cache_write_1h;
      aggregate.messageCount += row.assistant_messages;
      aggregate.userMessages += row.user_messages;
      aggregate.assistantMessages += row.assistant_messages;
      aggregate.toolCalls += row.tool_calls;
      if (row.has_unknown) aggregate.hasUnknown = true;
      if (row.first_at && (!aggregate.firstAt || row.first_at < aggregate.firstAt)) aggregate.firstAt = row.first_at;
      if (row.last_at && (!aggregate.lastAt || row.last_at > aggregate.lastAt)) aggregate.lastAt = row.last_at;
      aggregate.days.set(row.day, {
        costUsd: row.cost_usd,
        input: row.item_input,
        output: row.item_output,
        cacheRead: row.item_cache_read,
        cacheWrite: row.item_cache_write + row.item_cache_write_1h,
        messageCount: row.non_user_messages,
        hours: dayHours?.cost ?? Array.from({ length: 24 }, () => 0),
        hourTokens: dayHours?.tokens ?? emptyHourTokens(),
      });
    }
    const models = foldModelRows(modelsBySession.get(key) ?? []);
    aggregate.models = models;
    aggregate.sessionModel = sessionModelOf(models);
    for (const model of models) {
      if (!model.priced) aggregate.unpricedModels.push(model.model);
    }
    for (const row of toolsBySession.get(key) ?? []) {
      aggregate.tools.set(row.tool, (aggregate.tools.get(row.tool) ?? 0) + row.calls);
    }
    out.push(aggregate);
  }
  return out;
}

function allowedKeys(
  sessions: SessionRow[],
  groups: ProjectGroupIndex,
  projectPath: string | undefined,
  source: string | undefined,
): Set<string> | null {
  if (!projectPath && !source) return null;
  const filter = projectPath ? groups.groupOfCanonical(canonicalPath(projectPath)) : null;
  const allowed = new Set<string>();
  for (const session of sessions) {
    if (source !== undefined && session.source !== source) continue;
    if (filter !== null && groups.groupOfCanonical(canonicalPath(session.project_key)) !== filter) continue;
    allowed.add(conversationKey(session.source, session.conversation_id));
  }
  return allowed;
}

export function readCostSummary(db: DatabaseSync, query: StoreQuery): CostSummary {
  const started = performance.now();
  let windowRowCount = 0;
  try {
    return readCostSummaryInner(db, query, (count) => {
      windowRowCount = count;
    });
  } finally {
    const ms = performance.now() - started;
    queryStats.queries += 1;
    queryStats.totalMs += ms;
    queryStats.maxMs = Math.max(queryStats.maxMs, ms);
    queryStats.lastMs = ms;
    queryStats.lastWindowRows = windowRowCount;
    queryStats.maxWindowRows = Math.max(queryStats.maxWindowRows, windowRowCount);
  }
}

function readCostSummaryInner(db: DatabaseSync, query: StoreQuery, onWindowRows: (count: number) => void): CostSummary {
  const { config, groups, canMergeGroup } = costSummaryContext();
  const zone = rawZone(query);
  const now = new Date();
  const sessions = db
    .prepare('SELECT source, conversation_id, project_key, title, item_first_ms, item_last_ms FROM sessions')
    .all() as unknown as SessionRow[];
  const allowed = allowedKeys(sessions, groups, query.projectPath, query.source);
  // The source filter's own options come from the ledger, not from the
  // filtered answer: a filtered page must still know every runtime exists.
  const availableSources = [...new Set(sessions.map((row) => row.source))].sort();
  const candidates =
    allowed === null
      ? sessions
      : sessions.filter((row) => allowed.has(conversationKey(row.source, row.conversation_id)));

  let startDay: string;
  let endDay: string;
  if (query.kind === 'all') {
    let first: number | null = null;
    let last: number | null = null;
    for (const session of candidates) {
      if (session.item_first_ms !== null && (first === null || session.item_first_ms < first))
        first = session.item_first_ms;
      if (session.item_last_ms !== null && (last === null || session.item_last_ms > last)) last = session.item_last_ms;
    }
    startDay = first === null ? dayKey(now, zone.timeZone) : dayKey(first, zone.timeZone);
    endDay = last === null ? dayKey(now, zone.timeZone) : dayKey(last, zone.timeZone);
  } else {
    const bounds = periodBounds(query.kind, now, zone.timeZone, query.customStart, query.customEnd);
    startDay = bounds.startDay;
    endDay = bounds.endDay;
  }
  if (daysBetween(startDay, endDay) > COST_QUERY_DAY_SPAN_MAX) startDay = addDays(endDay, -COST_QUERY_DAY_SPAN_MAX);
  const period = makePeriod(query.kind, startDay, endDay, zone.timeZone);
  const periodStartMs = Date.parse(period.startAt);
  const periodEndMs = Date.parse(period.endAt);

  const dayRows = db
    .prepare(
      `SELECT * FROM session_day
       WHERE zone = ? AND day >= ? AND day <= ?`,
    )
    .all(zone.key, startDay, endDay) as unknown as DayDbRow[];
  const modelRows = db
    .prepare(
      `SELECT * FROM session_day_model
       WHERE zone = ? AND day >= ? AND day <= ?
       ORDER BY day, source, conversation_id, model`,
    )
    .all(zone.key, startDay, endDay) as unknown as ModelDbRow[];
  const toolRows = db
    .prepare(
      `SELECT * FROM session_day_tool
       WHERE zone = ? AND day >= ? AND day <= ?`,
    )
    .all(zone.key, startDay, endDay) as unknown as ToolDbRow[];
  const hourRows = db
    .prepare(
      `SELECT * FROM session_hour
       WHERE zone = ? AND day >= ? AND day <= ?`,
    )
    .all(zone.key, startDay, endDay) as unknown as HourDbRow[];

  const aggregates = aggregatesFromRows(candidates, dayRows, modelRows, toolRows, hourRows, groups, config, allowed);

  // Exact message times anchor the windows. A window that can appear in the
  // last 12 starts at most 60h before now; 70h leaves room for the 5h leading
  // edge. Single-day periods keep the exact old range.
  let windowLower = periodStartMs - WINDOW_MS;
  let windowUpper = periodEndMs;
  if (periodEndMs - periodStartMs > 2 * WINDOW_MS) {
    windowUpper = Math.min(periodEndMs, now.getTime());
    windowLower = Math.max(windowLower, windowUpper - WINDOW_QUERY_MS);
  }
  const windowRows =
    windowLower < windowUpper
      ? (db
          .prepare(
            `SELECT source, conversation_id, at_ms, cost_usd FROM session_events
             WHERE at_ms >= ? AND at_ms < ?`,
          )
          .all(windowLower, windowUpper) as unknown as WindowDbRow[])
      : [];
  onWindowRows(windowRows.length);
  const windowEvents = windowRows
    .filter((row) => allowed === null || allowed.has(conversationKey(row.source, row.conversation_id)))
    .map((row) => ({ at: row.at_ms, cost: row.cost_usd }));

  const floor = query.kind === 'all' ? null : periodStartMs;
  const summary = summarizeAggregates(aggregates, {
    kind: query.kind,
    period,
    timeZone: zone.timeZone,
    now,
    canMergeGroup,
    windowEvents,
    availableSources,
    sourceInfo: query.sourceInfo ?? [],
    indexedFiles: countIndexedFiles(db, floor, query.source),
    sessionSort: query.sessionSort,
    sessionOrder: query.sessionOrder,
  });

  const limit = Math.min(COST_SUMMARY_LIMIT_MAX, Math.max(1, Math.trunc(query.limit ?? 200)));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const sessionsSlice = summary.sessions.slice(offset, offset + limit);
  return { ...summary, sessions: sessionsSlice, coverage: query.coverage };
}
