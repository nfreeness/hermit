import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Item } from '@hermit/protocol';

/**
 * Internal rows ship as a summary line with the physical row number; the raw
 * JSON is read when the reader opens the disclosure. A session page can hold
 * hundreds of these rows, and the raw copy is most of their bytes.
 */
export function withoutInternalRaw(items: Item[]): Item[] {
  let stripped = false;
  const out = items.map((item) => {
    if (item.kind !== 'internal' || item.raw === undefined) return item;
    stripped = true;
    const { raw: _raw, ...rest } = item;
    return rest as Item;
  });
  return stripped ? out : items;
}

/**
 * One transcript row by the line number the parser stamped. The parser counts
 * parsed rows (empty and half-written lines are skipped), so the reader counts
 * the same way.
 */
export async function readTranscriptRow(file: string, line: number): Promise<Record<string, unknown> | null> {
  if (!Number.isInteger(line) || line < 0) return null;
  const stream = createReadStream(file, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  let index = 0;
  try {
    for await (const text of reader) {
      if (!text.trim()) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // Same skip as the parser: a half-written line is not counted.
        continue;
      }
      if (index === line) return row;
      index += 1;
    }
    return null;
  } finally {
    reader.close();
    stream.destroy();
  }
}
