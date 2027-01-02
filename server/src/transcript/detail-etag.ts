import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import type { DetailQueryInput, ParsedDetailBase } from './detail-pipeline.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import { turnDurationsDigest, type RecordedTurnDurations } from './turn-duration-overlay.js';

/**
 * Cheap conditional-request fingerprint for a full detail response.
 *
 * The full body can be large; hashing its serialized JSON only to answer a
 * revalidation would cost a whole extra serialization pass (or a worker parse)
 * before a 304. The response is a pure function of the request input, the
 * dynamic snapshot, the parent transcript file and (when requested) the
 * session's subagent files, so the file versions plus that input fingerprint
 * identify it. Any change to those inputs changes the ETag.
 */
export interface DetailEtagInput {
  sessionId: string;
  file: string | null;
  backend?: string | null;
  query?: DetailQueryInput;
  snapshot?: TranscriptDynamicSnapshot;
  emptyBase?: ParsedDetailBase | null;
  includeSubagents?: boolean;
  /** Hermit-recorded worked time overlaid on the turns; part of the projection version. */
  turnDurations?: RecordedTurnDurations;
  /** Codex display title overlay applied by the worker (part of the body). */
  displayTitle?: string;
}

/** File/directory evidence captured at one point in time. */
export interface DetailEtagSnapshot {
  fileVersion: string;
  subagentsVersion: string;
}

export function transcriptFileVersion(file: string): string {
  try {
    const stat = statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return 'missing';
  }
}

/** Async main-thread counterpart of {@link transcriptFileVersion}. */
export async function transcriptFileVersionAsync(file: string): Promise<string> {
  try {
    const stat = await statAsync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return 'missing';
  }
}

export function subagentDirectoryVersion(file: string | null | undefined, sessionId: string): string {
  if (!file) return '';
  return directoryVersion(path.join(path.dirname(file), sessionId, 'subagents'));
}

/** Async main-thread counterpart of {@link subagentDirectoryVersion}. */
export async function subagentDirectoryVersionAsync(
  file: string | null | undefined,
  sessionId: string,
): Promise<string> {
  if (!file) return '';
  return directoryVersionAsync(path.join(path.dirname(file), sessionId, 'subagents'));
}

function directoryVersion(dir: string): string {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return '';
  }
  const parts: string[] = [];
  for (const name of names) {
    let version = 'missing';
    try {
      const stat = statSync(path.join(dir, name), { bigint: true });
      version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch {
      /* vanished between readdir and stat; still a distinct fingerprint */
    }
    parts.push(`${name}=${version}`);
  }
  return parts.join('|');
}

async function directoryVersionAsync(dir: string): Promise<string> {
  let names: string[];
  try {
    names = (await readdirAsync(dir)).sort();
  } catch {
    return '';
  }
  const parts = await Promise.all(
    names.map(async (name) => {
      let version = 'missing';
      try {
        const stat = await statAsync(path.join(dir, name), { bigint: true });
        version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch {
        /* vanished between readdir and stat; still a distinct fingerprint */
      }
      return `${name}=${version}`;
    }),
  );
  return parts.join('|');
}

/** Capture the live evidence that a detail response must be built from. */
export function captureDetailEtagSnapshot(input: DetailEtagInput): DetailEtagSnapshot {
  const file = input.file;
  return {
    fileVersion: file ? transcriptFileVersion(file) : '',
    subagentsVersion: input.includeSubagents === true ? subagentDirectoryVersion(file, input.sessionId) : '',
  };
}

/** Async main-thread counterpart of {@link captureDetailEtagSnapshot}. */
export async function captureDetailEtagSnapshotAsync(input: DetailEtagInput): Promise<DetailEtagSnapshot> {
  const file = input.file;
  return {
    fileVersion: file ? await transcriptFileVersionAsync(file) : '',
    subagentsVersion: input.includeSubagents === true ? await subagentDirectoryVersionAsync(file, input.sessionId) : '',
  };
}

/** State-plane fields live outside the detail body and never move its ETag. */
function etagBodySnapshot(snapshot: TranscriptDynamicSnapshot | undefined): TranscriptDynamicSnapshot | null {
  if (!snapshot) return null;
  const { turnState: _turnState, runtimeState: _runtimeState, ...body } = snapshot;
  return body;
}

/** Compute an ETag bound to a previously captured evidence snapshot. */
export function detailEtagFromSnapshot(input: DetailEtagInput, snapshot: DetailEtagSnapshot): string {
  const fingerprint = JSON.stringify([
    input.sessionId,
    input.file ?? null,
    snapshot.fileVersion,
    input.backend ?? null,
    input.query ?? null,
    etagBodySnapshot(input.snapshot),
    input.emptyBase ?? null,
    input.includeSubagents === true,
    snapshot.subagentsVersion,
    turnDurationsDigest(input.turnDurations),
    input.displayTitle ?? null,
  ]);
  return `W/"${createHash('sha1').update(fingerprint).digest('base64url')}"`;
}

export function detailEtagFor(input: DetailEtagInput): string {
  return detailEtagFromSnapshot(input, captureDetailEtagSnapshot(input));
}

/** Async main-thread counterpart of {@link detailEtagFor}. */
export async function detailEtagForAsync(input: DetailEtagInput): Promise<string> {
  return detailEtagFromSnapshot(input, await captureDetailEtagSnapshotAsync(input));
}
