import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ViewRow } from './view.js';

/**
 * The row storage the view resolver reads. A plain `Map` works for tests and
 * small transcripts; `CompactViewRows` keeps the same metadata in column
 * arrays so a long transcript's graph stays a fraction of the size.
 */
export interface ViewRowMap {
  readonly size: number;
  get(uuid: string): ViewRow | undefined;
  has(uuid: string): boolean;
  set(uuid: string, row: ViewRow): this;
  keys(): IterableIterator<string>;
  values(): IterableIterator<ViewRow>;
  entries(): IterableIterator<[string, ViewRow]>;
  [Symbol.iterator](): IterableIterator<[string, ViewRow]>;
}

const FLAG_SIDECHAIN = 1;
const FLAG_PROMPT = 2;
const FLAG_ASSISTANT = 4;
const FLAG_EXCLUDE = 8;
const NO_PARENT = -1;
const EXTERNAL_PARENT = -2;
const PREVIEW_CHUNK_BYTES = 512 * 1024;

interface PreviewChunk {
  /** Compressed bytes once the chunk is sealed; null while it is active. */
  data: Buffer | null;
  rawLength: number;
}

class CompactRow implements ViewRow {
  constructor(
    private readonly store: CompactViewRows,
    private readonly index: number,
  ) {}

  get uuid(): string {
    return this.store.uuidAt(this.index);
  }
  get parent(): string | null {
    return this.store.parentAt(this.index);
  }
  get type(): string {
    return this.store.typeAt(this.index);
  }
  get subtype(): string | undefined {
    return this.store.subtypeAt(this.index);
  }
  get timestamp(): string | null {
    return this.store.timestampAt(this.index);
  }
  get entrypoint(): string | null {
    return this.store.entrypointAt(this.index);
  }
  get isSidechain(): boolean {
    return this.store.hasFlag(this.index, FLAG_SIDECHAIN);
  }
  get line(): number {
    return this.store.lineAt(this.index);
  }
  get isPrompt(): boolean {
    return this.store.hasFlag(this.index, FLAG_PROMPT);
  }
  get isAssistant(): boolean {
    return this.store.hasFlag(this.index, FLAG_ASSISTANT);
  }
  get messageId(): string | undefined {
    return this.store.messageIdAt(this.index);
  }
  get preview(): string {
    return this.store.previewAt(this.index);
  }
  get hasPreview(): boolean {
    return this.store.previewLengthAt(this.index) > 0;
  }
  get excludeFromLastRow(): boolean {
    return this.store.hasFlag(this.index, FLAG_EXCLUDE);
  }
}

/**
 * Columnar `ViewRow` map for parsed transcripts. Only the fields the view
 * resolver reads are stored, parents point at row indexes when possible, and
 * preview text lives in off-heap buffers decoded on demand.
 */
export class CompactViewRows implements ViewRowMap {
  private index = new Map<string, number>();
  private uuids: string[] = [];
  private parentIdx: Int32Array = new Int32Array(0);
  private parentExternal = new Map<number, string>();
  private typeIds: Uint16Array = new Uint16Array(0);
  private typeTable: string[] = [];
  private typeLookup = new Map<string, number>();
  private flags: Uint8Array = new Uint8Array(0);
  private lines: Int32Array = new Int32Array(0);
  private timestamps: (string | null)[] = [];
  private entrypoints = new Map<number, string>();
  private subtypes = new Map<number, string>();
  private messageIds: (string | undefined)[] = [];
  private previewChunkIds: Uint32Array = new Uint32Array(0);
  private previewOffsets: Uint32Array = new Uint32Array(0);
  private previewLengths: Uint16Array = new Uint16Array(0);
  private previewChunks: PreviewChunk[] = [];
  private activePreview = Buffer.allocUnsafe(PREVIEW_CHUNK_BYTES);
  private activePreviewChunk = -1;
  private activePreviewUsed = 0;
  private decompressedChunk: { id: number; raw: Buffer } | null = null;
  private count = 0;

  get size(): number {
    return this.count;
  }

  /**
   * Independent copy for incremental resolution: the caller appends rows to a
   * lightweight graph without keeping the cached view's arrays and preview
   * buffers alive twice. Sealed preview chunks are immutable and shared.
   */
  clone(): CompactViewRows {
    const copy = new CompactViewRows();
    copy.index = new Map(this.index);
    copy.uuids = this.uuids.slice();
    copy.parentIdx = this.parentIdx.slice(0, this.count);
    copy.parentExternal = new Map(this.parentExternal);
    copy.typeIds = this.typeIds.slice(0, this.count);
    copy.typeTable = this.typeTable.slice();
    copy.typeLookup = new Map(this.typeLookup);
    copy.flags = this.flags.slice(0, this.count);
    copy.lines = this.lines.slice(0, this.count);
    copy.timestamps = this.timestamps.slice();
    copy.entrypoints = new Map(this.entrypoints);
    copy.subtypes = new Map(this.subtypes);
    copy.messageIds = this.messageIds.slice();
    copy.previewChunkIds = this.previewChunkIds.slice(0, this.count);
    copy.previewOffsets = this.previewOffsets.slice(0, this.count);
    copy.previewLengths = this.previewLengths.slice(0, this.count);
    copy.previewChunks = this.previewChunks.map((chunk) => ({
      data: chunk.data,
      rawLength: chunk.rawLength,
    }));
    if (this.activePreviewUsed > 0) {
      this.activePreview.copy(copy.activePreview, 0, 0, this.activePreviewUsed);
    }
    copy.activePreviewChunk = this.activePreviewChunk;
    copy.activePreviewUsed = this.activePreviewUsed;
    copy.decompressedChunk = null;
    copy.count = this.count;
    return copy;
  }

  private ensureCapacity(next: number): void {
    if (next <= this.count) return;
    const growInt32 = (array: Int32Array): Int32Array => {
      if (next <= array.length) return array;
      const capacity = Math.max(next, Math.max(1024, array.length * 2));
      const expanded = new Int32Array(capacity);
      expanded.set(array);
      return expanded;
    };
    const growUint32 = (array: Uint32Array): Uint32Array => {
      if (next <= array.length) return array;
      const capacity = Math.max(next, Math.max(1024, array.length * 2));
      const expanded = new Uint32Array(capacity);
      expanded.set(array);
      return expanded;
    };
    const growUint16 = (array: Uint16Array): Uint16Array => {
      if (next <= array.length) return array;
      const capacity = Math.max(next, Math.max(1024, array.length * 2));
      const expanded = new Uint16Array(capacity);
      expanded.set(array);
      return expanded;
    };
    const growUint8 = (array: Uint8Array): Uint8Array => {
      if (next <= array.length) return array;
      const capacity = Math.max(next, Math.max(1024, array.length * 2));
      const expanded = new Uint8Array(capacity);
      expanded.set(array);
      return expanded;
    };
    this.parentIdx = growInt32(this.parentIdx);
    this.typeIds = growUint16(this.typeIds);
    this.flags = growUint8(this.flags);
    this.lines = growInt32(this.lines);
    this.previewChunkIds = growUint32(this.previewChunkIds);
    this.previewOffsets = growUint32(this.previewOffsets);
    this.previewLengths = growUint16(this.previewLengths);
  }

  private typeIdOf(type: string): number {
    const existing = this.typeLookup.get(type);
    if (existing !== undefined) return existing;
    const id = this.typeTable.length;
    this.typeTable.push(type);
    this.typeLookup.set(type, id);
    return id;
  }

  private appendPreview(text: string): { chunk: number; offset: number; length: number } | null {
    if (text.length === 0) return null;
    const length = Buffer.byteLength(text, 'utf8');
    if (length > 0xffff) return null;
    if (this.activePreviewChunk < 0) {
      this.previewChunks.push({ data: null, rawLength: 0 });
      this.activePreviewChunk = 0;
      this.activePreviewUsed = 0;
    } else if (this.activePreviewUsed + length > PREVIEW_CHUNK_BYTES) {
      const previousId = this.activePreviewChunk;
      const sealed = this.activePreview.subarray(0, this.activePreviewUsed);
      this.previewChunks[previousId] = {
        data: deflateRawSync(sealed),
        rawLength: this.activePreviewUsed,
      };
      if (this.decompressedChunk?.id === previousId) this.decompressedChunk = null;
      this.previewChunks.push({ data: null, rawLength: 0 });
      this.activePreviewChunk = this.previewChunks.length - 1;
      this.activePreviewUsed = 0;
    }
    const offset = this.activePreviewUsed;
    this.activePreview.write(text, offset, 'utf8');
    this.activePreviewUsed = offset + length;
    return { chunk: this.activePreviewChunk, offset, length };
  }

  set(uuid: string, row: ViewRow): this {
    if (this.index.has(uuid)) return this;
    const i = this.count;
    this.ensureCapacity(i + 1);
    this.index.set(uuid, i);
    this.uuids.push(uuid);
    if (row.parent === null) {
      this.parentIdx[i] = NO_PARENT;
    } else {
      const parent = this.index.get(row.parent);
      if (parent !== undefined) this.parentIdx[i] = parent;
      else {
        this.parentIdx[i] = EXTERNAL_PARENT;
        this.parentExternal.set(i, row.parent);
      }
    }
    this.typeIds[i] = this.typeIdOf(row.type);
    if (row.subtype !== undefined) this.subtypes.set(i, row.subtype);
    if (row.entrypoint !== null) this.entrypoints.set(i, row.entrypoint);
    this.messageIds.push(row.messageId);
    let flags = 0;
    if (row.isSidechain) flags |= FLAG_SIDECHAIN;
    if (row.isPrompt) flags |= FLAG_PROMPT;
    if (row.isAssistant) flags |= FLAG_ASSISTANT;
    if (row.excludeFromLastRow) flags |= FLAG_EXCLUDE;
    this.flags[i] = flags;
    this.lines[i] = row.line;
    this.timestamps.push(row.timestamp);
    const preview = this.appendPreview(row.preview);
    this.previewChunkIds[i] = preview ? preview.chunk : 0;
    this.previewOffsets[i] = preview ? preview.offset : 0;
    this.previewLengths[i] = preview ? preview.length : 0;
    this.count += 1;
    return this;
  }

  get(uuid: string): ViewRow | undefined {
    const i = this.index.get(uuid);
    return i === undefined ? undefined : new CompactRow(this, i);
  }

  has(uuid: string): boolean {
    return this.index.has(uuid);
  }

  uuidAt(i: number): string {
    return this.uuids[i]!;
  }
  parentAt(i: number): string | null {
    const parent = this.parentIdx[i]!;
    if (parent >= 0) return this.uuids[parent]!;
    if (parent === NO_PARENT) return null;
    return this.parentExternal.get(i) ?? null;
  }
  typeAt(i: number): string {
    return this.typeTable[this.typeIds[i]!]!;
  }
  subtypeAt(i: number): string | undefined {
    return this.subtypes.get(i);
  }
  timestampAt(i: number): string | null {
    return this.timestamps[i] ?? null;
  }
  entrypointAt(i: number): string | null {
    return this.entrypoints.get(i) ?? null;
  }
  hasFlag(i: number, flag: number): boolean {
    return (this.flags[i]! & flag) !== 0;
  }
  lineAt(i: number): number {
    return this.lines[i]!;
  }
  messageIdAt(i: number): string | undefined {
    return this.messageIds[i];
  }
  previewLengthAt(i: number): number {
    return this.previewLengths[i]!;
  }
  previewAt(i: number): string {
    const length = this.previewLengths[i]!;
    if (length === 0) return '';
    const chunkId = this.previewChunkIds[i]!;
    let raw: Buffer;
    if (chunkId === this.activePreviewChunk) {
      raw = this.activePreview;
    } else {
      const chunk = this.previewChunks[chunkId]!;
      if (this.decompressedChunk?.id !== chunkId) {
        this.decompressedChunk = { id: chunkId, raw: inflateRawSync(chunk.data!) };
      }
      raw = this.decompressedChunk.raw;
    }
    const offset = this.previewOffsets[i]!;
    return raw.toString('utf8', offset, offset + length);
  }

  *keys(): IterableIterator<string> {
    for (let i = 0; i < this.count; i += 1) yield this.uuids[i]!;
  }

  *values(): IterableIterator<ViewRow> {
    for (let i = 0; i < this.count; i += 1) yield new CompactRow(this, i);
  }

  *entries(): IterableIterator<[string, ViewRow]> {
    for (let i = 0; i < this.count; i += 1) yield [this.uuids[i]!, new CompactRow(this, i)];
  }

  [Symbol.iterator](): IterableIterator<[string, ViewRow]> {
    return this.entries();
  }
}
