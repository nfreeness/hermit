import { evictWeighted, totalWeight } from '../state/memoryBudget';

export interface WeightedCacheLimits {
  entries: number;
  weight: number;
}

export interface WeightedCacheStats {
  entries: number;
  weight: number;
  hits: number;
  misses: number;
  evictions: number;
}

/**
 * A small LRU cache bounded by both entry count and total weight. Every
 * large-text cache (highlighted tokens, parsed Markdown, parsed patches) uses
 * the same eviction policy as the transcript memory budget, so no cache grows
 * with the session length or the number of rows scrolled past.
 */
export class WeightedCache<V> {
  private readonly values = new Map<string, { value: V; weight: number }>();
  private readonly weights = new Map<string, number>();
  private total = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private readonly limits: WeightedCacheLimits;

  constructor(limits: WeightedCacheLimits) {
    this.limits = limits;
  }

  get(key: string): V | undefined {
    const entry = this.values.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // Refresh recency without copying the map.
    this.values.delete(key);
    this.values.set(key, entry);
    return entry.value;
  }

  peek(key: string): V | undefined {
    return this.values.get(key)?.value;
  }

  has(key: string): boolean {
    return this.values.has(key);
  }

  set(key: string, value: V, weight: number): void {
    const normalized = Math.max(0, weight);
    // An entry heavier than the whole cache would evict everything and then
    // immediately be evicted itself; skip it instead.
    if (normalized > this.limits.weight) return;
    if (this.values.has(key)) {
      this.total -= this.weights.get(key) ?? 0;
      this.values.delete(key);
      this.weights.delete(key);
    }
    this.values.set(key, { value, weight: normalized });
    this.weights.set(key, normalized);
    this.total += normalized;
    if (this.values.size <= this.limits.entries && this.total <= this.limits.weight) return;
    const victims = evictWeighted(this.values.keys(), this.weights, totalWeight(this.weights), this.limits);
    for (const victim of victims) {
      this.values.delete(victim);
      const dropped = this.weights.get(victim) ?? 0;
      this.weights.delete(victim);
      this.total -= dropped;
      this.evictions += 1;
    }
  }

  delete(key: string): void {
    if (!this.values.has(key)) return;
    this.values.delete(key);
    this.total -= this.weights.get(key) ?? 0;
    this.weights.delete(key);
  }

  clear(): void {
    this.values.clear();
    this.weights.clear();
    this.total = 0;
  }

  stats(): WeightedCacheStats {
    return {
      entries: this.values.size,
      weight: this.total,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}
