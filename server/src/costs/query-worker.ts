/**
 * Cost summary query executed inside a cost-lane worker.
 *
 * The main thread never opens the ledger. Each job carries the committed
 * config snapshot and layout version it was submitted for; a changed layout
 * version drops the shared worktree resolver cache before the query so merge,
 * hidden and linked-worktree rules follow the current config and disk state.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { worktrees } from '../claude/worktree-root.js';
import { openReader } from './store/schema.js';
import { readCostSummary, type StoreQuery } from './store/read.js';
import { costQueryStats, type CostQueryStats } from './query-stats.js';
import type { CostSummary } from '@hermit/protocol';

export interface CostQueryRequest extends StoreQuery {
  config: AppConfig;
  configRevision: number;
  layoutVersion: string;
}

export interface CostQueryResponse {
  summary: CostSummary;
  stats: CostQueryStats;
}

let reader: DatabaseSync | null = null;
let lastLayoutVersion: string | null = null;

function ensureReader(): DatabaseSync {
  if (!reader) reader = openReader();
  return reader;
}

export function closeWorkerCostReader(): void {
  try {
    reader?.close();
  } catch {
    /* already closed */
  }
  reader = null;
}

process.once('exit', closeWorkerCostReader);

export function readWorkerCostSummary(request: CostQueryRequest): CostQueryResponse {
  if (request.layoutVersion !== lastLayoutVersion) {
    worktrees.clear();
    lastLayoutVersion = request.layoutVersion;
  }
  const before = costQueryStats();
  const {
    config,
    configRevision: _configRevision,
    layoutVersion: _layoutVersion,
    context: _context,
    ...query
  } = request;
  let summary: CostSummary;
  const db = ensureReader();
  db.exec('BEGIN');
  try {
    summary = readCostSummary(db, { ...query, context: { config, worker: true } });
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* keep the original error */
    }
    throw error;
  }
  const after = costQueryStats();
  return {
    summary,
    stats: {
      queries: Math.max(0, after.queries - before.queries),
      totalMs: Math.max(0, after.totalMs - before.totalMs),
      maxMs: after.maxMs,
      lastMs: after.lastMs,
      lastWindowRows: after.lastWindowRows,
      maxWindowRows: after.maxWindowRows,
    },
  };
}
