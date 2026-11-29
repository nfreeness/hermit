import type { Item } from '@hermit/protocol';

/**
 * Rows a delta must re-send although they sit before the client's cursor,
 * because their content changes while their id stays put:
 *
 * - the open turn's plan card is rewritten on every `update_plan`;
 * - the newest assistant row absorbs each tool result as it lands, and loses
 *   the pending mark an external turn put on a call that has since returned.
 *
 * A delta that only appends would leave every other device on the snapshot it
 * took first — the visible symptom is a finished call still showing as running
 * with a ticking clock. Only the newest row of each kind is re-sent: an older
 * assistant row never changes once the next one exists, and the cursor row
 * itself already travels in `items`.
 */
export function mutatedItems(items: Item[], index: number): Item[] {
  const out: Item[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind !== 'plan') continue;
    if (i < index) out.push(item);
    break;
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind !== 'assistant') continue;
    if (i < index) out.push(item);
    break;
  }
  return out;
}
