import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Item, RunSnapshot } from '@hermit/protocol';
import { RUN_RESYNC_VERSION, sha256Hex } from '@hermit/protocol';
import { RunLiveAccumulator, type PendingQuestionState } from './run-transition.js';
import type { SpoolToWorker, WorkerToSpool } from './run-spool.js';

interface WorkerRun {
  runId: string;
  file: string;
  seq: number;
  fileBytes: number;
  handle: FileHandle | null;
  accumulator: RunLiveAccumulator;
  softWatermarkBytes: number;
  runLimitBytes: number;
  writeChunkBytes: number;
  failWritesAfterBytes?: number;
}

const DEFAULT_WRITE_CHUNK_BYTES = 256 * 1024;

function normalizeChunkBytes(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return DEFAULT_WRITE_CHUNK_BYTES;
  return Math.floor(value);
}

interface PendingResync {
  resyncId: string;
  runId: string;
  sessionId: string | null;
  seq: number;
  buffer: Buffer;
  chunkBytes: number;
  totalChunks: number;
  sha256: string;
}

type SnapshotRecord = {
  k: 'snapshot';
  v: number;
  seq: number;
  items: Item[];
  questions: Array<[string, PendingQuestionState]>;
};
type EventRecord = { k: 'event'; seq: number; msg: Parameters<RunLiveAccumulator['apply']>[0] };
type SpoolRecord = SnapshotRecord | EventRecord;

class SpoolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

let post: (message: WorkerToSpool) => void = () => {};
const runs = new Map<string, WorkerRun>();
const resyncs = new Map<string, PendingResync>();
let chain: Promise<void> = Promise.resolve();

export function startSpoolWorker(send: (message: WorkerToSpool) => void): void {
  post = send;
  post({ type: 'ready' });
}

export function handleSpoolMessage(message: SpoolToWorker): void {
  chain = chain.then(() => handle(message)).catch((error: unknown) => reportError(message, error));
}

async function handle(message: SpoolToWorker): Promise<void> {
  switch (message.type) {
    case 'open':
      return openRun(message);
    case 'reopen':
      return reopenRun(message);
    case 'append':
      return appendEvent(message);
    case 'close':
      return closeRun(message.runId);
    case 'resync':
      return startResync(message);
    case 'resync-ack':
      return ackResync(message.resyncId, message.index);
    case 'resync-cancel':
      resyncs.delete(message.resyncId);
      return;
  }
}

function reportError(message: SpoolToWorker, error: unknown): void {
  const code =
    error instanceof SpoolError
      ? error.code
      : error && typeof error === 'object' && (error as { code?: string }).code === 'ENOSPC'
        ? 'spool_write_failed'
        : 'spool_write_failed';
  const detail =
    error instanceof SpoolError
      ? error.message
      : error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'write_failed';
  if (message.type === 'resync' || message.type === 'resync-ack') {
    const resyncId = 'resyncId' in message ? message.resyncId : '';
    const entry = resyncs.get(resyncId);
    if (entry) resyncs.delete(resyncId);
    post({
      type: 'resync-error',
      resyncId,
      runId: entry?.runId ?? '',
      code: 'resync_unavailable',
      message: detail,
    });
    return;
  }
  const runId = 'runId' in message ? message.runId : '';
  post({
    type: 'spool-error',
    runId,
    code: code === 'spool_limit' ? 'spool_limit' : 'spool_write_failed',
    detail,
  });
}

function recordLine(record: SpoolRecord): Buffer {
  return Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
}

export interface ChunkedWriteHandle {
  write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }>;
}

/**
 * Write a buffer in bounded chunks at an explicit offset. Each chunk awaits
 * the previous write, so the worker never hands a large record to the fs as
 * one unbounded write.
 */
export async function writeChunked(
  handle: ChunkedWriteHandle,
  buffer: Uint8Array,
  position: number,
  chunkBytes: number,
): Promise<number> {
  const chunk = normalizeChunkBytes(chunkBytes);
  let written = 0;
  while (written < buffer.length) {
    const end = Math.min(buffer.length, written + chunk);
    let offset = written;
    while (offset < end) {
      const { bytesWritten } = await handle.write(buffer, offset, end - offset, position + offset);
      if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
        throw new SpoolError('spool_write_failed', 'short_write');
      }
      offset += bytesWritten;
    }
    written = end;
  }
  return written;
}

async function writeAt(run: WorkerRun, buffer: Buffer): Promise<void> {
  if (!run.handle) throw new SpoolError('spool_write_failed', 'handle_closed');
  if (run.failWritesAfterBytes !== undefined && run.fileBytes + buffer.length > run.failWritesAfterBytes) {
    throw new SpoolError('spool_write_failed', 'ENOSPC');
  }
  await writeChunked(run.handle, buffer, run.fileBytes, run.writeChunkBytes);
  run.fileBytes += buffer.length;
  if (run.fileBytes > run.runLimitBytes) throw new SpoolError('spool_limit', 'run_limit');
}

async function openRun(message: Extract<SpoolToWorker, { type: 'open' }>): Promise<void> {
  const existing = runs.get(message.runId);
  if (existing) {
    await closeRun(message.runId);
  }
  const handle = await fs.promises.open(message.file, 'w+', 0o600);
  const accumulator = new RunLiveAccumulator({
    runId: message.runId,
    sessionId: '',
    backend: '',
    startedAt: new Date().toISOString(),
  });
  accumulator.hydrate(message.items, message.questions, message.seq);
  const run: WorkerRun = {
    runId: message.runId,
    file: message.file,
    seq: message.seq,
    fileBytes: 0,
    handle,
    accumulator,
    softWatermarkBytes: message.softWatermarkBytes,
    runLimitBytes: message.runLimitBytes,
    writeChunkBytes: normalizeChunkBytes(message.writeChunkBytes),
    ...(message.failWritesAfterBytes !== undefined ? { failWritesAfterBytes: message.failWritesAfterBytes } : {}),
  };
  runs.set(message.runId, run);
  const snapshot: SnapshotRecord = {
    k: 'snapshot',
    v: 1,
    seq: message.seq,
    items: message.items,
    questions: message.questions,
  };
  await writeAt(run, recordLine(snapshot));
  post({ type: 'open-ack', runId: message.runId, seq: run.seq, fileBytes: run.fileBytes });
}

/**
 * Reattach to a spool file after the worker died. The file may end with a
 * partially written record (the crash cut the write); that tail is truncated
 * and the state is rebuilt from the last complete snapshot + events. Pending
 * writes the main thread replays are deduplicated by seq in `appendEvent`.
 */
async function reopenRun(message: Extract<SpoolToWorker, { type: 'reopen' }>): Promise<void> {
  const existing = runs.get(message.runId);
  if (existing) {
    runs.delete(message.runId);
    try {
      await existing.handle?.close();
    } catch {
      /* already closed */
    }
  }
  try {
    await fs.promises.unlink(`${message.file}.tmp`);
  } catch {
    /* no leftover compaction temp file */
  }
  let raw: Buffer;
  try {
    raw = await fs.promises.readFile(message.file);
  } catch {
    throw new SpoolError('spool_write_failed', 'reopen_missing');
  }
  const lastNewline = raw.lastIndexOf(0x0a);
  let end = lastNewline >= 0 ? lastNewline + 1 : 0;
  let snapshot: SnapshotRecord | null = null;
  const events: EventRecord[] = [];
  let offset = 0;
  while (offset < end) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl < 0 || nl >= end) break;
    const line = raw.subarray(offset, nl).toString('utf8');
    if (line.length > 0) {
      let record: SpoolRecord;
      try {
        record = JSON.parse(line) as SpoolRecord;
      } catch {
        end = offset;
        break;
      }
      if (!snapshot) {
        if (record.k !== 'snapshot') {
          end = offset;
          break;
        }
        snapshot = record;
      } else if (record.k === 'event') {
        events.push(record);
      }
    }
    offset = nl + 1;
  }
  if (!snapshot) {
    throw new SpoolError('spool_write_failed', 'reopen_incomplete');
  }
  if (end < raw.length) {
    try {
      await fs.promises.truncate(message.file, end);
    } catch {
      throw new SpoolError('spool_write_failed', 'reopen_truncate_failed');
    }
  }
  const handle = await fs.promises.open(message.file, 'r+', 0o600);
  const accumulator = new RunLiveAccumulator({
    runId: message.runId,
    sessionId: '',
    backend: '',
    startedAt: new Date().toISOString(),
  });
  accumulator.hydrate(snapshot.items, snapshot.questions, snapshot.seq);
  for (const event of events) accumulator.apply(event.msg);
  const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : snapshot.seq;
  const run: WorkerRun = {
    runId: message.runId,
    file: message.file,
    seq: lastSeq,
    fileBytes: end,
    handle,
    accumulator,
    softWatermarkBytes: message.softWatermarkBytes,
    runLimitBytes: message.runLimitBytes,
    writeChunkBytes: normalizeChunkBytes(message.writeChunkBytes),
    ...(message.failWritesAfterBytes !== undefined ? { failWritesAfterBytes: message.failWritesAfterBytes } : {}),
  };
  runs.set(message.runId, run);
  post({ type: 'open-ack', runId: message.runId, seq: run.seq, fileBytes: run.fileBytes });
}

async function appendEvent(message: Extract<SpoolToWorker, { type: 'append' }>): Promise<void> {
  const run = runs.get(message.runId);
  if (!run) return;
  if (message.seq <= run.seq) {
    // Already on disk from before the crash; acknowledge without duplicating.
    post({ type: 'append-ack', runId: message.runId, seq: message.seq, bytes: 0, fileBytes: run.fileBytes });
    return;
  }
  run.accumulator.apply(message.message);
  run.seq = message.seq;
  const line = recordLine({ k: 'event', seq: message.seq, msg: message.message });
  await writeAt(run, line);
  post({ type: 'append-ack', runId: message.runId, seq: message.seq, bytes: line.length, fileBytes: run.fileBytes });
  if (run.fileBytes >= run.softWatermarkBytes) await compactRun(run);
}

/**
 * Soft watermark: replace the append-only history with a fresh snapshot of
 * the current materialized state, so superseded deltas stop occupying disk.
 */
async function compactRun(run: WorkerRun): Promise<void> {
  const snapshot: SnapshotRecord = {
    k: 'snapshot',
    v: 1,
    seq: run.seq,
    items: run.accumulator.snapshotItems(),
    questions: [...run.accumulator.pendingQuestions()],
  };
  const tmp = `${run.file}.tmp`;
  const buffer = recordLine(snapshot);
  if (run.failWritesAfterBytes !== undefined && buffer.length > run.failWritesAfterBytes) {
    throw new SpoolError('spool_write_failed', 'ENOSPC');
  }
  const tmpHandle = await fs.promises.open(tmp, 'w', 0o600);
  try {
    await writeChunked(tmpHandle, buffer, 0, run.writeChunkBytes);
  } finally {
    await tmpHandle.close();
  }
  await run.handle?.close();
  run.handle = null;
  await fs.promises.rename(tmp, run.file);
  run.handle = await fs.promises.open(run.file, 'r+', 0o600);
  const removed = run.fileBytes - buffer.length;
  run.fileBytes = buffer.length;
  if (buffer.length > run.runLimitBytes) throw new SpoolError('spool_limit', 'run_limit');
  post({ type: 'compacted', runId: run.runId, fileBytes: run.fileBytes, removedBytes: Math.max(0, removed) });
}

async function closeRun(runId: string): Promise<void> {
  const run = runs.get(runId);
  if (!run) return;
  runs.delete(runId);
  try {
    await run.handle?.close();
  } catch {
    /* already closed */
  }
  try {
    await fs.promises.unlink(run.file);
  } catch {
    /* already gone */
  }
  try {
    await fs.promises.unlink(`${run.file}.tmp`);
  } catch {
    /* no leftover compaction temp file */
  }
  post({ type: 'closed', runId });
}

async function rebuildFromSpool(run: WorkerRun, boundarySeq: number): Promise<Item[]> {
  let text: string;
  try {
    text = await fs.promises.readFile(run.file, 'utf8');
  } catch {
    throw new SpoolError('resync_unavailable', 'spool_missing');
  }
  const lines = text.split('\n');
  let snapshot: SnapshotRecord | null = null;
  const events: EventRecord[] = [];
  for (const line of lines) {
    if (!line) continue;
    let record: SpoolRecord;
    try {
      record = JSON.parse(line) as SpoolRecord;
    } catch {
      throw new SpoolError('resync_unavailable', 'spool_corrupt');
    }
    if (!snapshot) {
      if (record.k !== 'snapshot') throw new SpoolError('resync_unavailable', 'spool_incomplete');
      snapshot = record;
      continue;
    }
    if (record.k === 'event' && record.seq <= boundarySeq) events.push(record);
  }
  if (!snapshot) throw new SpoolError('resync_unavailable', 'spool_incomplete');
  const accumulator = new RunLiveAccumulator({
    runId: run.runId,
    sessionId: '',
    backend: '',
    startedAt: new Date().toISOString(),
  });
  accumulator.hydrate(snapshot.items, snapshot.questions, snapshot.seq);
  for (const event of events) accumulator.apply(event.msg);
  return accumulator.snapshotItems();
}

async function startResync(message: Extract<SpoolToWorker, { type: 'resync' }>): Promise<void> {
  let items: Item[];
  if (message.mode === 'inline') {
    items = message.items ?? [];
  } else {
    const run = runs.get(message.runId);
    if (!run) {
      post({
        type: 'resync-error',
        resyncId: message.resyncId,
        runId: message.runId,
        code: 'resync_unavailable',
      });
      return;
    }
    items = await rebuildFromSpool(run, message.boundarySeq);
  }
  const runState: RunSnapshot = { ...message.runState, events: [], seq: message.boundarySeq };
  const payload = { version: RUN_RESYNC_VERSION, run: runState, items };
  const buffer = Buffer.from(JSON.stringify(payload), 'utf8');
  const sha256 = sha256Hex(buffer);
  const totalChunks = buffer.length === 0 ? 0 : Math.ceil(buffer.length / message.chunkBytes);
  resyncs.set(message.resyncId, {
    resyncId: message.resyncId,
    runId: message.runId,
    sessionId: runState.sessionId,
    seq: message.boundarySeq,
    buffer,
    chunkBytes: message.chunkBytes,
    totalChunks,
    sha256,
  });
  post({
    type: 'resync-start',
    resyncId: message.resyncId,
    runId: message.runId,
    sessionId: runState.sessionId,
    seq: message.boundarySeq,
    totalBytes: buffer.length,
    totalChunks,
    sha256,
    chunkBytes: message.chunkBytes,
  });
}

function ackResync(resyncId: string, index: number): void {
  const entry = resyncs.get(resyncId);
  if (!entry) return;
  const next = index + 1;
  if (next < entry.totalChunks) {
    const start = next * entry.chunkBytes;
    const end = Math.min(entry.buffer.length, start + entry.chunkBytes);
    const data = entry.buffer.subarray(start, end).toString('base64');
    post({ type: 'resync-chunk', resyncId, runId: entry.runId, index: next, data });
    return;
  }
  resyncs.delete(resyncId);
  post({
    type: 'resync-commit',
    resyncId,
    runId: entry.runId,
    seq: entry.seq,
    totalBytes: entry.buffer.length,
    totalChunks: entry.totalChunks,
    sha256: entry.sha256,
  });
}
