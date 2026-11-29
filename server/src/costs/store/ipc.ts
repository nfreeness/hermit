/**
 * Messages between the HTTP thread and the costs indexer worker.
 *
 * The worker owns the only write connection. The main thread asks it to look
 * at new paths or pricing, and reads the status it pushes; it never opens the
 * database for writing.
 */
import type { CostStatus } from '@hermit/protocol';

export type MainToIndexer =
  | { type: 'sync'; id?: number }
  | { type: 'notify' }
  | { type: 'pricing' }
  | { type: 'shutdown' };

export type IndexerToMain =
  | { type: 'ready'; schemaVersion: number; localZone: string }
  | { type: 'status'; status: CostStatus }
  | { type: 'synced'; id?: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'stopped' };
