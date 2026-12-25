import { statSync } from 'node:fs';
import { readTurnDurations } from '../state/turn-durations.js';
import { subagentDirectoryVersion, transcriptFileVersion } from './detail-etag.js';
import { turnDurationsDigest } from './turn-duration-overlay.js';

/**
 * Snapshot of the filesystem inputs that identify one transcript version.
 *
 * It is captured inside the parse workers (and at boot) so request and
 * broadcast paths only compare the stored snapshot with the parsed result
 * instead of statting/reading from the main thread.
 */
export interface FileMetaSnapshot {
  fileIdentity: string;
  key: string;
  subagentsDigest?: string;
  turnDurationsDigest?: string;
}

/**
 * Capture the snapshot. Returns null when the file is missing or stat fails;
 * callers inside workers treat that as a missing result, boot callers as an
 * absent identity.
 *
 * Workers receive the turn-duration digest from the main thread (the snapshot
 * lives in the main process memory), so `options.turnDurationsDigest` takes
 * precedence over the local snapshot there.
 */
export function captureFileMeta(
  file: string,
  sessionId: string,
  options: { turnDurationsDigest?: string } = {},
): FileMetaSnapshot | null {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  const fileIdentity = transcriptFileVersion(file);
  if (fileIdentity === 'missing') return null;
  const subagentsDigest = subagentDirectoryVersion(file, sessionId);
  let durationsDigest: string | undefined;
  try {
    const digest =
      options.turnDurationsDigest !== undefined
        ? options.turnDurationsDigest
        : turnDurationsDigest(readTurnDurations(sessionId));
    if (digest) durationsDigest = digest;
  } catch {
    /* turn durations are optional metadata */
  }
  return {
    fileIdentity,
    key: `${stat.mtimeMs}:${stat.size}`,
    ...(subagentsDigest ? { subagentsDigest } : {}),
    ...(durationsDigest ? { turnDurationsDigest: durationsDigest } : {}),
  };
}
