import type { Item } from '@hermit/protocol';
import { plainText, truncateUnit, type SearchUnit } from './session-search.js';

/**
 * Transcript rows to search units. Kept apart from the matcher so the same
 * conversion runs in a worker (the read model's index job) and on the main
 * thread, with no module state between them.
 */

/** User prompts, assistant text blocks and recaps become searchable units. */
export function extractUnits(items: Item[]): SearchUnit[] {
  const units: SearchUnit[] = [];
  const push = (
    id: string,
    itemId: string,
    turnId: string | undefined,
    role: SearchUnit['role'],
    timestamp: string | null,
    raw: string,
  ) => {
    const text = truncateUnit(plainText(raw));
    if (!text) return;
    units.push({
      id,
      itemId,
      ...(turnId ? { turnId } : {}),
      role,
      timestamp,
      text,
    });
  };

  for (const item of items) {
    if (item.kind === 'user') {
      push(`user:${item.id}`, item.id, item.turnId, 'user', item.timestamp, item.text);
      continue;
    }
    if (item.kind === 'assistant') {
      let blockIndex = 0;
      for (const block of item.blocks) {
        if (block.kind !== 'text') continue;
        push(`${item.id}:${blockIndex}`, item.id, item.turnId, 'assistant', item.timestamp, block.text);
        blockIndex += 1;
      }
      continue;
    }
    if (item.kind === 'recap') {
      push(`recap:${item.id}`, item.id, item.turnId, 'recap', item.timestamp, item.text);
    }
  }
  return units;
}
