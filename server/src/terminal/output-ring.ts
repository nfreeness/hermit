/**
 * Byte-bounded output ring for terminal reattach snapshots.
 *
 * The old string buffer sliced by UTF-16 code units, so a multibyte output
 * could exceed 256KB of memory and split surrogate pairs. Chunks are kept as
 * UTF-8 bytes here; appending and trimming never concatenate the whole ring,
 * and only `toString()` pays the snapshot copy on attach.
 */
export const TERMINAL_RING_BYTES = 256 * 1024;

export interface OutputRingStats {
  bytes: number;
  limit: number;
  chunks: number;
}

export class OutputRing {
  private chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit: number = TERMINAL_RING_BYTES) {}

  get byteLength(): number {
    return this.bytes;
  }

  append(data: string): void {
    if (!data) return;
    let chunk = Buffer.from(data, 'utf8');
    if (chunk.length === 0) return;
    if (chunk.length >= this.limit) {
      chunk = chunk.subarray(chunk.length - this.limit);
      this.chunks = [chunk];
      this.bytes = chunk.length;
      this.trimLeadingContinuation();
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    let excess = this.bytes - this.limit;
    while (excess > 0 && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      if (first.length <= excess) {
        this.chunks.shift();
        this.bytes -= first.length;
        excess -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.bytes -= excess;
        excess = 0;
      }
    }
    this.trimLeadingContinuation();
  }

  /** Drop a partial UTF-8 sequence at the front left by byte trimming. */
  private trimLeadingContinuation(): void {
    const first = this.chunks[0];
    if (!first || first.length === 0) return;
    let skip = 0;
    while (skip < first.length && skip < 4 && (first[skip]! & 0xc0) === 0x80) skip += 1;
    if (skip === 0) return;
    if (skip >= first.length) {
      this.chunks.shift();
      this.bytes -= first.length;
    } else {
      this.chunks[0] = first.subarray(skip);
      this.bytes -= skip;
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    return Buffer.concat(this.chunks, this.bytes).toString('utf8');
  }

  clear(): void {
    this.chunks = [];
    this.bytes = 0;
  }

  stats(): OutputRingStats {
    return { bytes: this.bytes, limit: this.limit, chunks: this.chunks.length };
  }
}
