/**
 * Bounded idempotency table for API->Runner requests keyed by
 * `(method, idempotencyKey)`: TTL 10 minutes, capacity 4096, LRU eviction.
 *
 * Pure in-memory helper (clock injectable); B2 wires it into the Runner RPC
 * server for the methods listed in `RUNNER_RPC_IDEMPOTENT_METHODS`. An entry
 * is touched on read so recently replayed keys survive eviction.
 */
export const RUNNER_RPC_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
export const RUNNER_RPC_IDEMPOTENCY_CAPACITY = 4096;

export interface RunnerRpcIdempotencyRecord<T = unknown> {
  method: string;
  idempotencyKey: string;
  storedAt: number;
  result: T;
}

export interface RunnerRpcIdempotencyOptions {
  ttlMs?: number;
  capacity?: number;
  now?: () => number;
}

export type IdempotencyLookup<T> = { hit: true; result: T; storedAt: number } | { hit: false };

export class RunnerRpcIdempotencyTable<T = unknown> {
  private readonly entries = new Map<string, RunnerRpcIdempotencyRecord<T>>();
  private readonly ttlMs: number;
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(options: RunnerRpcIdempotencyOptions = {}) {
    this.ttlMs = options.ttlMs ?? RUNNER_RPC_IDEMPOTENCY_TTL_MS;
    this.capacity = options.capacity ?? RUNNER_RPC_IDEMPOTENCY_CAPACITY;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(method: string, idempotencyKey: string): IdempotencyLookup<T> {
    const key = tableKey(method, idempotencyKey);
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (this.isExpired(entry, this.now())) {
      this.entries.delete(key);
      return { hit: false };
    }
    // Refresh insertion order for LRU.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, result: entry.result, storedAt: entry.storedAt };
  }

  set(method: string, idempotencyKey: string, result: T): void {
    const at = this.now();
    this.pruneExpired(at);
    const key = tableKey(method, idempotencyKey);
    this.entries.delete(key);
    this.entries.set(key, { method, idempotencyKey, storedAt: at, result });
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  prune(now: number = this.now()): number {
    return this.pruneExpired(now);
  }

  clear(): void {
    this.entries.clear();
  }

  private isExpired(entry: RunnerRpcIdempotencyRecord<T>, now: number): boolean {
    return now - entry.storedAt >= this.ttlMs;
  }

  private pruneExpired(now: number): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry, now)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

function tableKey(method: string, idempotencyKey: string): string {
  return JSON.stringify([method, idempotencyKey]);
}
