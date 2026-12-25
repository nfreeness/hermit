/**
 * Shared read-model storage version constants.
 *
 * Kept dependency-free and side-effect-free so the store, its tests and the
 * perf validation script read the same numbers without booting config/state.
 *
 * Schema 5 stores tail projections as zstd-compressed `tail_data BLOB`, with
 * `tail_bytes` keeping the logical JSON byte length for the 64 MiB budget.
 */
export const STORE_SCHEMA_VERSION = 5;
export const READ_MODEL_VERSION = 11;
