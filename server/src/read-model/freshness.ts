import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { ReadModelProfile } from '@hermit/protocol';
import { transcriptFormat, transcriptFormatAsync } from '../transcript/format.js';

/**
 * Incremental freshness for the transcript watchers.
 *
 * Observing a write is never skipped: for every filesystem event the watcher
 * reads only the bytes appended since the last observation and asks whether any
 * complete line is one the runtime declared as a title row. A full reparse and
 * a broadcast happen only when such a line (or an unknown file position) is
 * seen — reading stays O(new bytes), while the expensive parse stays rare.
 *
 * The cursor is advanced by both sides: this module moves past content it has
 * judged, and the read model reports the byte size of every transcript it
 * actually parsed. A missing or rewound cursor is `unknown`, which callers
 * treat as "parse it", so a restarted server or a rewritten file is never
 * silently skipped.
 */

type AppendKind = 'unknown' | 'content' | 'metadata';

interface Cursor {
  file: string;
  /** Byte position just past the last complete line we judged. */
  offset: number;
}

const cursors = new Map<string, Cursor>();
/** Read the append in bounded chunks; a long offline backlog stays O(chunks). */
const CHUNK_BYTES = 256 * 1024;
/**
 * A single line with no newline yet can be a huge tool result. Beyond this the
 * bytes are treated as content: a title row is never this large, and holding
 * the whole line would defeat reading only the append.
 */
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** After a real parse, later appends start at the bytes that were read. */
export function noteParsedSize(id: string, file: string, size: number): void {
  const current = cursors.get(id);
  if (current && current.file === file) {
    // The parsed size is the new baseline: it advances past bytes the watcher
    // already judged, and a smaller value means the file was rewritten.
    current.offset = size;
    return;
  }
  cursors.set(id, { file, offset: size });
}

/** The session's file is gone or rewritten under another id; start over. */
export function forgetAppendCursor(id: string): void {
  cursors.delete(id);
}

function lineType(line: string): string | null {
  if (!line.trim()) return null;
  try {
    const row = JSON.parse(line) as Record<string, unknown>;
    return typeof row.type === 'string' ? row.type : null;
  } catch {
    // A half-written line is not evidence either way; it stays unconsumed.
    return null;
  }
}

interface ScanResult {
  hit: boolean;
  /** Byte position just past the last complete newline. */
  consumed: number;
}

function scanLines(file: string, from: number, size: number, types: Set<string>): ScanResult | null {
  const fd = openSync(file, 'r');
  let position = from;
  let consumed = from;
  let pending = Buffer.alloc(0);
  let hit = false;
  const inspect = (line: Buffer): void => {
    const type = lineType(line.toString('utf8'));
    if (type !== null && types.has(type)) hit = true;
  };
  try {
    while (position < size) {
      const length = Math.min(CHUNK_BYTES, size - position);
      const buffer = Buffer.allocUnsafe(length);
      const read = readSync(fd, buffer, 0, length, position);
      if (read <= 0) return null;
      position += read;
      const combined =
        pending.length > 0 ? Buffer.concat([pending, buffer.subarray(0, read)]) : buffer.subarray(0, read);
      let start = 0;
      for (;;) {
        const newline = combined.indexOf(10, start);
        if (newline < 0) break;
        inspect(combined.subarray(start, newline));
        start = newline + 1;
        // Byte position (absolute) just past this newline.
        consumed = position - combined.length + start;
      }
      pending = combined.subarray(start);
      if (pending.length > MAX_PENDING_BYTES) {
        // Not a title row (they are small), and the next newline closes it.
        pending = Buffer.alloc(0);
      }
    }
  } finally {
    closeSync(fd);
  }
  return { hit, consumed };
}

/**
 * Judge one filesystem event for a session.
 *
 * - `metadata`: the append contains a declared title line (or a first-message
 *   runtime still has no title); the caller reparses and broadcasts.
 * - `content`: only conversation bytes; the caller's other readers (the
 *   external-turn tracker, the run manager) decide when a reparse is due.
 * - `unknown`: no trustworthy cursor — the caller must parse and establish one.
 */
async function scanLinesAsync(
  file: string,
  from: number,
  size: number,
  types: Set<string>,
): Promise<ScanResult | null> {
  const handle = await open(file, 'r');
  let position = from;
  let consumed = from;
  let pending = Buffer.alloc(0);
  let hit = false;
  const inspect = (line: Buffer): void => {
    const type = lineType(line.toString('utf8'));
    if (type !== null && types.has(type)) hit = true;
  };
  try {
    while (position < size) {
      const length = Math.min(CHUNK_BYTES, size - position);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead <= 0) return null;
      position += bytesRead;
      const combined =
        pending.length > 0 ? Buffer.concat([pending, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const newline = combined.indexOf(10, start);
        if (newline < 0) break;
        inspect(combined.subarray(start, newline));
        start = newline + 1;
        consumed = position - combined.length + start;
      }
      pending = combined.subarray(start);
      if (pending.length > MAX_PENDING_BYTES) pending = Buffer.alloc(0);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  return { hit, consumed };
}

function precheck(profile: ReadModelProfile, hasTitle: boolean): { kind: AppendKind } | { types: Set<string> } {
  if (profile.title.source === 'none') return { kind: 'content' };
  if (profile.title.source === 'first-user-message') return { kind: hasTitle ? 'content' : 'metadata' };
  const declared = profile.title.lineTypes;
  if (!declared || declared.length === 0) return { kind: 'content' };
  return { types: new Set(declared) };
}

export function classifyAppend(id: string, file: string, profile: ReadModelProfile, hasTitle = false): AppendKind {
  // A packed transcript cannot be judged by file bytes: its decompressed
  // positions do not line up with the archive's, so any cursor over it is
  // meaningless. It is frozen and read whole, so every observation is a parse.
  if (transcriptFormat(file) !== 'plain') return 'unknown';
  const short = precheck(profile, hasTitle);
  if ('kind' in short) return short.kind;
  const types = short.types;

  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return 'unknown';
  }
  const cursor = cursors.get(id);
  if (!cursor || cursor.file !== file || size < cursor.offset) return 'unknown';
  if (size === cursor.offset) return 'content';

  let scanned: ScanResult | null;
  try {
    scanned = scanLines(file, cursor.offset, size, types);
  } catch {
    return 'unknown';
  }
  if (!scanned) return 'unknown';
  cursor.offset = scanned.consumed;
  return scanned.hit ? 'metadata' : 'content';
}

const TITLE_ONLY_APPEND_MAX_BYTES = 256 * 1024;

/**
 * Whether the appended bytes `[from, to)` contain at least one row and every
 * non-empty complete line is a declared title metadata row for this profile.
 * Anything else (another row type, invalid/partial JSON, a rewind or oversized
 * range, a packed transcript, or a profile without appended title rows) cannot
 * be proven metadata-only and returns false.
 */
export async function isTitleOnlyAppendRange(
  file: string,
  from: number,
  to: number,
  profile: ReadModelProfile,
): Promise<boolean> {
  if (profile.title.source !== 'appended-line') return false;
  const declared = profile.title.lineTypes;
  if (!declared || declared.length === 0) return false;
  if ((await transcriptFormatAsync(file)) !== 'plain') return false;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) return false;
  if (to - from > TITLE_ONLY_APPEND_MAX_BYTES) return false;
  const types = new Set(declared);
  const buffer = Buffer.alloc(to - from);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, 'r');
  } catch {
    return false;
  }
  try {
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, from + filled);
      if (bytesRead <= 0) return false;
      filled += bytesRead;
    }
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
  const lines = buffer.toString('utf8').split('\n');
  let sawRow = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return false;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const type = (row as Record<string, unknown>).type;
    if (typeof type !== 'string' || !types.has(type)) return false;
    sawRow = true;
  }
  return sawRow;
}

/**
 * Async variant of `classifyAppend` for watcher callbacks. It shares the same
 * cursor map so sync and async callers see one baseline.
 */
export async function classifyAppendAsync(
  id: string,
  file: string,
  profile: ReadModelProfile,
  hasTitle = false,
): Promise<AppendKind> {
  if ((await transcriptFormatAsync(file)) !== 'plain') return 'unknown';
  const short = precheck(profile, hasTitle);
  if ('kind' in short) return short.kind;
  const types = short.types;

  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return 'unknown';
  }
  const cursor = cursors.get(id);
  if (!cursor || cursor.file !== file || size < cursor.offset) return 'unknown';
  if (size === cursor.offset) return 'content';

  let scanned: ScanResult | null;
  try {
    scanned = await scanLinesAsync(file, cursor.offset, size, types);
  } catch {
    return 'unknown';
  }
  if (!scanned) return 'unknown';
  cursor.offset = scanned.consumed;
  return scanned.hit ? 'metadata' : 'content';
}

/** Test hook: start a fresh process-like state. */
export function __resetAppendCursorsForTests(): void {
  cursors.clear();
}

/** Test hook: the byte position the watcher will read from next. */
export function __appendCursorForTests(id: string): number | null {
  return cursors.get(id)?.offset ?? null;
}
