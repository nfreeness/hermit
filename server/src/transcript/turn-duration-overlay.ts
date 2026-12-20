/**
 * Hermit's recorded worked time for UI turns, layered on the turns read from a
 * transcript.
 *
 * The transcript is read-only and keeps only runtime-native `turn_duration`
 * rows or raw row spans; those do not match the live activity clock. The
 * recorded value in `turn-durations.json` is the authoritative final value for
 * turns Hermit drove, so every detail read path (main-thread fallback and the
 * interactive worker) applies this same overlay. A turn without a record
 * keeps the parser's native-over-span fallback, and the `source` enum is never
 * rewritten.
 *
 * Kept free of `fs` and config: the interactive worker imports this module
 * without pulling in the state directory.
 */
export type RecordedTurnDurations = Readonly<Record<string, number>>;

interface TimedTurn {
  id: string;
  durationMs?: number;
}

function recordedValue(recorded: RecordedTurnDurations | null | undefined, turnId: string): number | undefined {
  if (!recorded || !Object.hasOwn(recorded, turnId)) return undefined;
  const value = recorded[turnId];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Copy turns that have a recorded duration with the record applied. Turns
 * without a record, the parser/compact caches and the input array are never
 * mutated; when nothing applies the input array itself is returned.
 */
export function applyRecordedTurnDurations<T extends TimedTurn>(
  turns: T[] | undefined,
  recorded: RecordedTurnDurations | null | undefined,
): T[] | undefined {
  if (!turns || turns.length === 0 || !recorded) return turns;
  if (Object.keys(recorded).length === 0) return turns;
  let changed = false;
  const next = turns.map((turn) => {
    const value = recordedValue(recorded, turn.id);
    if (value === undefined) return turn;
    changed = true;
    return { ...turn, durationMs: value };
  });
  return changed ? next : turns;
}

/**
 * Stable digest of the recorded durations that is part of the detail
 * projection fingerprint (ETag and worker job dedupe key). Key insertion order
 * does not matter; an absent or empty record is the empty string and any
 * non-empty record is a non-empty string, so empty and non-empty records can
 * never look like the same projection.
 */
export function turnDurationsDigest(recorded: RecordedTurnDurations | null | undefined): string {
  if (!recorded) return '';
  const keys = Object.keys(recorded).sort();
  if (keys.length === 0) return '';
  const pairs: Array<[string, number]> = [];
  for (const key of keys) {
    const value = recordedValue(recorded, key);
    if (value !== undefined) pairs.push([key, value]);
  }
  return pairs.length === 0 ? '' : JSON.stringify(pairs);
}
