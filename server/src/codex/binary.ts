import type { RuntimeAvailability } from '../agent/registry.js';
import { executableMissReason, resolveExecutable } from '../process/executable.js';

/** The configured CLI, or the name found on PATH when it is not. */
export function codexCommand(): string {
  return process.env.CODEX_BIN || 'codex';
}

/**
 * The binary the spawner will actually run, resolved through PATH. The
 * connection fingerprints this file so an in-place upgrade is noticed even
 * when `CODEX_BIN` names a bare command.
 */
export function codexBinaryPath(): string {
  return resolveExecutable('codex', process.env.CODEX_BIN) ?? 'codex';
}

/**
 * Whether this machine can start the Codex CLI at all, and why not. The single
 * implementation: `codexCliAvailable` derives its boolean from it, and the
 * registry, extension provider and warm-up all read this answer.
 *
 * `reason` is for server-side diagnosis; user-visible copy stays on the client.
 */
export function codexAvailability(): RuntimeAvailability {
  const override = process.env.CODEX_BIN;
  if (resolveExecutable('codex', override)) return { available: true };
  return {
    available: false,
    reason: override ? executableMissReason('CODEX_BIN', override) : '在 PATH 中找不到 Codex CLI',
  };
}

/** Boolean view of {@link codexAvailability}, for callers that only gate. */
export function codexCliAvailable(): boolean {
  return codexAvailability().available;
}
