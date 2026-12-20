/**
 * One in-flight detail request and its serial catch-up loop.
 *
 * The server broadcasts `sessions_changed` after it has read the change; a
 * request already on the wire may predate that broadcast. Callers that arrive
 * while it runs join it (`join()`), and the flight remembers that a caller
 * arrived after its request was actually sent (`started`). When the attempt
 * settles, one follow-up runs for those joins. A join while the follow-up is on
 * the wire asks for one more round, and so on; every extra round is paid for
 * by a real join, never by a timer or a fixed retry count.
 *
 * The caller owns registration (which ref holds the flight) and clears it in
 * `release()`, which runs inside this loop before the promise settles.
 */
export interface DetailFlight<T, K> {
  /** The key joiners match against; updates as a delta advances its cursor. */
  key: K;
  promise: Promise<T>;
  /** The current attempt has put its request on the wire. */
  started: boolean;
  /** A caller joined after the current attempt started. */
  invalidated: boolean;
  /** The request sequence number submitted by the current attempt. */
  seq: number;
  markStarted(seq: number): void;
  updateKey(key: K): void;
  join(): Promise<T>;
}

export interface DetailFlightAttemptResult<T> {
  value: T;
  rerunAllowed: boolean;
}

export interface DetailFlightOptions<T, K> {
  initialKey: K;
  attempt(key: K, flight: DetailFlight<T, K>): Promise<DetailFlightAttemptResult<T>>;
  /** Still allowed to start another round (registration, sequence, target). */
  canRerun(flight: DetailFlight<T, K>): boolean;
  /** Runs synchronously in the loop body before the promise settles. */
  release?(flight: DetailFlight<T, K>): void;
}

export function runDetailFlight<T, K>(options: DetailFlightOptions<T, K>): DetailFlight<T, K> {
  const flight: DetailFlight<T, K> = {
    key: options.initialKey,
    // Replaced below before the loop can settle; the IIFE runs synchronously
    // up to its first await, where the attempt has not touched this field.
    promise: undefined as unknown as Promise<T>,
    started: false,
    invalidated: false,
    seq: -1,
    markStarted(seq) {
      flight.started = true;
      flight.seq = seq;
    },
    updateKey(key) {
      flight.key = key;
    },
    join() {
      if (flight.started) flight.invalidated = true;
      return flight.promise;
    },
  };
  flight.promise = (async () => {
    try {
      while (true) {
        flight.invalidated = false;
        flight.started = false;
        const result = await options.attempt(flight.key, flight);
        if (!flight.invalidated || !result.rerunAllowed) return result.value;
        if (!options.canRerun(flight)) return result.value;
      }
    } finally {
      options.release?.(flight);
    }
  })();
  return flight;
}
