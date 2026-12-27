import { closeSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';

/**
 * The on-disk shape of a transcript.
 *
 * A runtime may append plain JSON lines, or pack a finished transcript with
 * zstd/gzip. The reader hides that difference: callers get the same lines and
 * never branch on the extension themselves.
 */
export type TranscriptFormat = 'plain' | 'zstd' | 'gzip';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

/** The format an extension promises, or null when the name says nothing. */
function formatFromName(file: string): TranscriptFormat | null {
  const lower = file.toLowerCase();
  if (lower.endsWith('.zst') || lower.endsWith('.zstd')) return 'zstd';
  if (lower.endsWith('.gz')) return 'gzip';
  return null;
}

function magicOf(file: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(4);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return read > 0 ? buffer.subarray(0, read) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

async function magicOfAsync(file: string): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.allocUnsafe(4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > 0 ? buffer.subarray(0, bytesRead) : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function formatFromMagic(magic: Buffer | null, hint?: TranscriptFormat): TranscriptFormat {
  if (magic && magic.length >= 4 && magic.subarray(0, 4).equals(ZSTD_MAGIC)) return 'zstd';
  if (magic && magic.length >= 2 && magic.subarray(0, 2).equals(GZIP_MAGIC)) return 'gzip';
  return hint ?? 'plain';
}

/**
 * Decide how to open a file. The extension wins: a `.jsonl.zst` that is not
 * valid zstd must fail loudly instead of being parsed as JSON text. A plain
 * name is still checked against the magic bytes, so a packed transcript that
 * kept a `.jsonl` name opens correctly.
 */
export function transcriptFormat(file: string, hint?: TranscriptFormat): TranscriptFormat {
  const named = formatFromName(file);
  if (named) return named;
  return formatFromMagic(magicOf(file), hint);
}

/** Async variant of `transcriptFormat` for event-loop callbacks. */
export async function transcriptFormatAsync(file: string, hint?: TranscriptFormat): Promise<TranscriptFormat> {
  const named = formatFromName(file);
  if (named) return named;
  return formatFromMagic(await magicOfAsync(file), hint);
}
