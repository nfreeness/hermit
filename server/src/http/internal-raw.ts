import type { Item } from '@hermit/protocol';
import { readValidLine } from '../transcript/line-index.js';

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
 * One transcript row by the valid-line number the parser stamped. Uses the
 * shared sparse-checkpoint reader: non-empty, <= MAX_INDEX_LINE_BYTES,
 * JSON.parse succeeds and yields a truthy row; empty, bad, falsy and overlong
 * lines are skipped without being counted.
 */
export async function readTranscriptRow(file: string, line: number): Promise<Record<string, unknown> | null> {
  if (!Number.isInteger(line) || line < 0) return null;
  return readValidLine(file, line);
}
