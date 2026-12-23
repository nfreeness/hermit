/**
 * Hybrid-logical-clock orders shared by the server, HTTP and WebSocket
 * clients. Content order versions transcript content and is immutable once
 * assigned; state order is allocated per dynamic response/frame. Comparing
 * orders is numeric and only meaningful within one epoch.
 */
export interface Order {
  epoch: string;
  /** Milliseconds from the hybrid logical clock. */
  ms: number;
  /** Sequence within the millisecond. */
  seq: number;
}

export type ContentOrder = Order;
export type StateOrder = Order;

export function isOrder(value: unknown): value is Order {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const order = value as Record<string, unknown>;
  return (
    typeof order.epoch === 'string' &&
    order.epoch.length > 0 &&
    order.epoch.length <= 128 &&
    typeof order.ms === 'number' &&
    Number.isSafeInteger(order.ms) &&
    order.ms >= 0 &&
    typeof order.seq === 'number' &&
    Number.isSafeInteger(order.seq) &&
    order.seq >= 0
  );
}

/**
 * Numeric comparison within one epoch: negative when `a < b`, zero when
 * equal, positive when `a > b`. Orders from different epochs are not
 * comparable; `null` tells the caller to treat them as unrelated.
 */
export function compareOrder(a: Order, b: Order): number | null {
  if (a.epoch !== b.epoch) return null;
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  return 0;
}

export function orderEquals(a: Order, b: Order): boolean {
  return a.epoch === b.epoch && a.ms === b.ms && a.seq === b.seq;
}

/** True only when both orders share an epoch and `a` is strictly later. */
export function orderAfter(a: Order, b: Order): boolean {
  return compareOrder(a, b) !== null && compareOrder(a, b)! > 0;
}

/** The later order when both share an epoch; otherwise `a`. */
export function laterOrder(a: Order, b: Order): Order {
  const cmp = compareOrder(a, b);
  return cmp !== null && cmp < 0 ? b : a;
}
