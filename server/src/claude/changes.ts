import { closeSync, openSync } from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_INDEX_LINE_BYTES,
  TranscriptChangedError,
  preservesSnapshotPrefix,
  snapshotFd,
  snapshotFileHandle,
  streamFdLinesAsync,
  streamFdLinesSync,
} from '../transcript/read.js';
import type {
  TurnChangeFile,
  TurnChangePartial,
  TurnChangeStatus,
  TurnChanges,
  TurnDiffHunk,
  TurnFileDiff,
} from '@hermit/protocol';

/**
 * A turn's file change as the transcript records it. The transcript is the
 * source of truth: the working tree can have moved on (a later turn, a user
 * save), but the tool result still says exactly what this turn did.
 *
 * Only line counts live in parse state. Hunks are read from the transcript on
 * demand, so a long conversation does not retain every diff it ever produced.
 */
export interface FileChange {
  absolutePath: string;
  status: TurnChangeStatus;
  additions: number;
  deletions: number;
  /** Number of tool edits folded into these counts. */
  edits: number;
  binary?: true;
  userModified?: true;
}

interface ToolResultObject {
  filePath?: unknown;
  content?: unknown;
  type?: unknown;
  structuredPatch?: unknown;
  userModified?: unknown;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function countNewlines(text: string): number {
  if (!text) return 0;
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

function parsePatch(value: unknown): TurnDiffHunk[] {
  if (!Array.isArray(value)) return [];
  const hunks: TurnDiffHunk[] = [];
  for (const raw of value) {
    const entry = asObject(raw);
    if (!entry) continue;
    const lines = Array.isArray(entry.lines)
      ? entry.lines.filter((line): line is string => typeof line === 'string')
      : [];
    if (lines.length === 0) continue;
    hunks.push({
      oldStart: typeof entry.oldStart === 'number' ? entry.oldStart : 0,
      oldLines: typeof entry.oldLines === 'number' ? entry.oldLines : 0,
      newStart: typeof entry.newStart === 'number' ? entry.newStart : 0,
      newLines: typeof entry.newLines === 'number' ? entry.newLines : 0,
      lines,
    });
  }
  return hunks;
}

function patchCounts(hunks: TurnDiffHunk[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) deletions += 1;
    }
  }
  return { additions, deletions };
}

/** The path the panel shows: repo-relative when it lives under the session cwd. */
function displayPathFor(absolutePath: string, cwd: string | null): string {
  if (!cwd) return absolutePath;
  const relative = path.relative(cwd, absolutePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return absolutePath;
  }
  return relative.split(path.sep).join('/');
}

/**
 * Reads one file-writing tool result. `structuredPatch` is what Edit, Write
 * and MultiEdit leave on the user row; Read keeps its path under `file`, and
 * Bash/MCP tools have no patch at all, so those return null.
 */
export function changeFromToolResult(toolName: string, result: unknown): FileChange | null {
  if (toolName !== 'Edit' && toolName !== 'Write' && toolName !== 'MultiEdit' && toolName !== 'NotebookEdit') {
    return null;
  }
  const value = asObject(result) as ToolResultObject | null;
  if (!value || typeof value.filePath !== 'string' || !value.filePath) return null;
  const absolutePath = value.filePath;
  const hunks = parsePatch(value.structuredPatch);
  const created = value.type === 'create';
  const status: TurnChangeStatus = created ? 'added' : 'modified';
  const counts = patchCounts(hunks);
  if (created && hunks.length === 0 && typeof value.content === 'string') {
    counts.additions = countNewlines(value.content);
  }
  const binary = typeof value.content === 'string' && value.content.includes('\0');
  return {
    absolutePath,
    status,
    additions: counts.additions,
    deletions: counts.deletions,
    edits: 1,
    ...(binary ? { binary: true as const } : {}),
    ...(value.userModified === true ? { userModified: true as const } : {}),
  };
}

export function mergeFileChange(existing: FileChange, incoming: FileChange): FileChange {
  const status =
    existing.status === 'added' || incoming.status === 'added'
      ? 'added'
      : incoming.status === 'deleted'
        ? 'deleted'
        : existing.status;
  return {
    absolutePath: existing.absolutePath,
    status,
    additions: existing.additions + incoming.additions,
    deletions: existing.deletions + incoming.deletions,
    edits: existing.edits + 1,
    ...(existing.binary || incoming.binary ? { binary: true as const } : {}),
    ...(existing.userModified || incoming.userModified ? { userModified: true as const } : {}),
  };
}

function toWireFile(change: FileChange, cwd: string | null): TurnChangeFile {
  return {
    path: displayPathFor(change.absolutePath, cwd),
    status: change.status,
    additions: change.additions,
    deletions: change.deletions,
    edits: change.edits,
    ...(change.binary ? { binary: true as const } : {}),
    ...(change.userModified ? { userModified: true as const } : {}),
  };
}

/**
 * Folds one turn's changes into the wire shape. Counts are the sum of what the
 * turn's edits did; a file edited several times keeps one row and the total
 * number of added/removed lines, which is what the card promises.
 */
export function foldTurnChanges(
  turnId: string,
  changes: Iterable<FileChange>,
  cwd: string | null,
  partials: Iterable<TurnChangePartial> = [],
): TurnChanges | undefined {
  const files: TurnChangeFile[] = [...changes]
    .map((change) => toWireFile(change, cwd))
    .sort((a, b) => a.path.localeCompare(b.path));
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  const gaps = [...new Set(partials)];
  return {
    turnId,
    files,
    total: files.length,
    additions,
    deletions,
    ...(gaps.length > 0 ? { partial: gaps } : {}),
  };
}

/** One edit as read back from a transcript row. */
interface FileEditEvent {
  promptId: string | null;
  timestamp: string | null;
  absolutePath: string;
  status: TurnChangeStatus;
  additions: number;
  deletions: number;
  hunks: TurnDiffHunk[];
  binary?: true;
}

interface TranscriptEdits {
  events: FileEditEvent[];
  /** Opening user-row uuid → that row's promptId. */
  promptByTurn: Map<string, string>;
}

const editCache = new Map<string, { key: string; value: TranscriptEdits }>();

let afterReadHook: ((file: string) => void) | null = null;
/** Test hook: run after the streamed read and before the final snapshot check. */
export function __setTranscriptReadHookForTests(hook: ((file: string) => void) | null): void {
  afterReadHook = hook;
}
const EDIT_CACHE_LIMIT = 16;

function rememberEdits(file: string, key: string, value: TranscriptEdits): TranscriptEdits {
  editCache.delete(file);
  editCache.set(file, { key, value });
  while (editCache.size > EDIT_CACHE_LIMIT) {
    const first = editCache.keys().next().value;
    if (first === undefined) break;
    editCache.delete(first);
  }
  return value;
}

function hunksFromRow(result: Record<string, unknown>): TurnDiffHunk[] {
  const hunks = parsePatch(result.structuredPatch);
  if (hunks.length > 0) return hunks;
  if (result.type === 'create' && typeof result.content === 'string') {
    if (result.content === '') return [];
    const lines = result.content.split('\n');
    if (result.content.endsWith('\n')) lines.pop();
    return [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: lines.length,
        lines: lines.map((line) => `+${line}`),
      },
    ];
  }
  return [];
}

/**
 * Reads every file-writing tool result in a transcript, keyed by prompt. One
 * full read is cached per (file, mtime, size); the review panel asks for a
 * different file on every click, and re-reading a 10 MB transcript each time
 * would make browsing a turn feel broken.
 */
function createEditCollector(includeSidechain: boolean): {
  events: FileEditEvent[];
  promptByTurn: Map<string, string>;
  handleLine: (line: string) => void;
} {
  const events: FileEditEvent[] = [];
  const promptByTurn = new Map<string, string>();
  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (row.type !== 'user') return;
    // Agent transcripts are sidechain throughout; a main transcript can hold
    // inline sidechain rows from older CLI versions.
    if (!includeSidechain && row.isSidechain === true) return;
    const promptId = typeof row.promptId === 'string' ? row.promptId : null;
    if (typeof row.uuid === 'string' && promptId) promptByTurn.set(row.uuid, promptId);
    const result = asObject(row.toolUseResult);
    if (!result || typeof result.filePath !== 'string' || !result.filePath) return;
    const message = asObject(row.message);
    const content = Array.isArray(message?.content) ? message.content : [];
    let isError = false;
    for (const block of content) {
      const entry = asObject(block);
      if (entry?.type === 'tool_result' && entry.is_error === true) isError = true;
    }
    if (isError) return;
    const hunks = hunksFromRow(result);
    const counts = patchCounts(hunks);
    if (result.type === 'create' && typeof result.content === 'string' && hunks.length === 0) {
      counts.additions = countNewlines(result.content);
    }
    const binary = typeof result.content === 'string' && result.content.includes('\0');
    events.push({
      promptId,
      timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
      absolutePath: result.filePath,
      status: result.type === 'create' ? 'added' : 'modified',
      additions: counts.additions,
      deletions: counts.deletions,
      hunks,
      ...(binary ? { binary: true as const } : {}),
    });
  };
  return { events, promptByTurn, handleLine };
}

function transcriptEdits(file: string, includeSidechain = false): TranscriptEdits {
  const mode = includeSidechain ? 'side' : 'main';
  for (let attempt = 0; ; attempt += 1) {
    let fd = -1;
    try {
      fd = openSync(file, 'r');
      const beforeBig = snapshotFd(fd);
      const key = `${beforeBig.mtimeNs}:${beforeBig.ctimeNs}:${beforeBig.size}:${mode}`;
      const cached = editCache.get(file);
      if (cached && cached.key === key) {
        editCache.delete(file);
        editCache.set(file, cached);
        return cached.value;
      }
      const size = Number(beforeBig.size);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new TranscriptChangedError('transcript size is not representable');
      }
      const { events, promptByTurn, handleLine } = createEditCollector(includeSidechain);
      const stream = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, handleLine);
      if (stream.bytesRead !== size) {
        throw new TranscriptChangedError('transcript ended before the snapshot size');
      }
      if (stream.skippedLongLines > 0) {
        console.warn('[transcript] 跳过长行', {
          file,
          scope: 'transcriptEdits',
          skippedLongLines: stream.skippedLongLines,
        });
      }
      afterReadHook?.(file);
      if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) {
        throw new TranscriptChangedError('transcript changed during edit read');
      }
      // The key stays the pre-read snapshot: an append during the read did
      // not change the prefix that produced these events.
      return rememberEdits(file, key, { events, promptByTurn });
    } catch (error) {
      if (attempt === 0 && error instanceof TranscriptChangedError) continue;
      throw error;
    } finally {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          /* the descriptor is already gone */
        }
      }
    }
  }
}

/**
 * Async main-thread counterpart of {@link transcriptEdits}: same cache,
 * snapshot checks and parsing, but the transcript is read through a promise
 * file handle so request paths never block the event loop on disk I/O.
 */
async function transcriptEditsAsync(file: string, includeSidechain = false): Promise<TranscriptEdits> {
  const mode = includeSidechain ? 'side' : 'main';
  for (let attempt = 0; ; attempt += 1) {
    let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
    try {
      handle = await openAsync(file, 'r');
      const beforeBig = await snapshotFileHandle(handle);
      const key = `${beforeBig.mtimeNs}:${beforeBig.ctimeNs}:${beforeBig.size}:${mode}`;
      const cached = editCache.get(file);
      if (cached && cached.key === key) {
        editCache.delete(file);
        editCache.set(file, cached);
        return cached.value;
      }
      const size = Number(beforeBig.size);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new TranscriptChangedError('transcript size is not representable');
      }
      const { events, promptByTurn, handleLine } = createEditCollector(includeSidechain);
      const stream = await streamFdLinesAsync({ fd: handle.fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, handleLine);
      if (stream.bytesRead !== size) {
        throw new TranscriptChangedError('transcript ended before the snapshot size');
      }
      if (stream.skippedLongLines > 0) {
        console.warn('[transcript] 跳过长行', {
          file,
          scope: 'transcriptEdits',
          skippedLongLines: stream.skippedLongLines,
        });
      }
      afterReadHook?.(file);
      if (!preservesSnapshotPrefix(beforeBig, await snapshotFileHandle(handle))) {
        throw new TranscriptChangedError('transcript changed during edit read');
      }
      return rememberEdits(file, key, { events, promptByTurn });
    } catch (error) {
      if (attempt === 0 && error instanceof TranscriptChangedError) continue;
      throw error;
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          /* the descriptor is already gone */
        }
      }
    }
  }
}

function matchesPath(event: FileEditEvent, requested: string, cwd: string | null): boolean {
  if (event.absolutePath === requested) return true;
  return displayPathFor(event.absolutePath, cwd) === requested;
}

function inWindow(event: FileEditEvent, since: string | null, until: string | null): boolean {
  if (!event.timestamp) return false;
  if (since && event.timestamp < since) return false;
  if (until && event.timestamp > until) return false;
  return true;
}

const MAX_DIFF_LINES = 20_000;

function buildFileDiff(requested: string, events: FileEditEvent[]): TurnFileDiff | null {
  if (events.length === 0) return null;
  let additions = 0;
  let deletions = 0;
  let binary = false;
  let added = false;
  const hunks: TurnDiffHunk[] = [];
  let lines = 0;
  let truncated = false;
  for (const event of events) {
    additions += event.additions;
    deletions += event.deletions;
    if (event.binary) binary = true;
    if (event.status === 'added') added = true;
    for (const hunk of event.hunks) {
      if (lines >= MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      const room = MAX_DIFF_LINES - lines;
      const kept = hunk.lines.slice(0, room);
      if (kept.length < hunk.lines.length) truncated = true;
      hunks.push({ ...hunk, lines: kept });
      lines += kept.length;
    }
    if (lines >= MAX_DIFF_LINES) truncated = true;
  }
  return {
    path: requested,
    status: added ? 'added' : 'modified',
    additions,
    deletions,
    ...(binary ? { binary: true as const } : {}),
    edits: events.length,
    hunks,
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/**
 * The diff one main-agent turn recorded for one file. The turn's time window
 * is the reliable key: `promptId` can change mid-turn when a notification or
 * queued message is injected, so only use it when no window is known.
 */
export function turnFileDiff(
  transcript: string,
  turnId: string,
  requested: string,
  cwd: string | null,
  window: { since: string | null; until: string | null } | null = null,
): TurnFileDiff | null {
  const { events, promptByTurn } = transcriptEdits(transcript);
  const promptId = promptByTurn.get(turnId) ?? null;
  const matched = events.filter((event) => {
    if (!matchesPath(event, requested, cwd)) return false;
    if (window) return inWindow(event, window.since, window.until);
    return promptId ? event.promptId === promptId : true;
  });
  return buildFileDiff(requested, matched);
}

/**
 * Every file one agent transcript recorded, merged by path. Resumed agents
 * keep writing into the same transcript, so all of it counts as that launch's
 * work; the parent turn is identified by the tool_use id, not by timestamps.
 */
function wireAgentEvents(events: FileEditEvent[], cwd: string | null): TurnChangeFile[] {
  const merged = new Map<string, FileChange>();
  for (const event of events) {
    const change: FileChange = {
      absolutePath: event.absolutePath,
      status: event.status,
      additions: event.additions,
      deletions: event.deletions,
      edits: 1,
      ...(event.binary ? { binary: true as const } : {}),
    };
    const existing = merged.get(change.absolutePath);
    merged.set(change.absolutePath, existing ? mergeFileChange(existing, change) : change);
  }
  return [...merged.values()].map((change) => toWireFile(change, cwd)).sort((a, b) => a.path.localeCompare(b.path));
}

export function agentFileChanges(transcript: string, cwd: string | null): TurnChangeFile[] {
  const { events } = transcriptEdits(transcript, true);
  return wireAgentEvents(events, cwd);
}

/** Async main-thread counterpart of {@link agentFileChanges}. */
export async function agentFileChangesAsync(transcript: string, cwd: string | null): Promise<TurnChangeFile[]> {
  const { events } = await transcriptEditsAsync(transcript, true);
  return wireAgentEvents(events, cwd);
}

/** The diff one agent recorded for one file, over the whole transcript. */
export function subagentFileDiff(transcript: string, requested: string, cwd: string | null): TurnFileDiff | null {
  const { events } = transcriptEdits(transcript, true);
  const matched = events.filter((event) => matchesPath(event, requested, cwd));
  return buildFileDiff(requested, matched);
}
