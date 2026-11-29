import type { DatabaseSync, StatementSync } from 'node:sqlite';

const cache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/**
 * A connection-scoped prepared-statement cache. Each `DatabaseSync.prepare`
 * compiles SQL again; the ledger writes the same handful of statements
 * hundreds of thousands of times. The writer is single-threaded and the reader
 * only selects, so a statement can be reused until its connection closes.
 */
export function prepared(db: DatabaseSync, sql: string): StatementSync {
  let statements = cache.get(db);
  if (!statements) {
    statements = new Map();
    cache.set(db, statements);
  }
  let statement = statements.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    statements.set(sql, statement);
  }
  return statement;
}
