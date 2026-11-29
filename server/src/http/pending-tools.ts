import type { Item } from '@hermit/protocol';

/**
 * A transcript written by another client has no live event stream: the tool
 * row lands before the tool runs and its result lands after. While that client
 * is busy, the tool blocks of the open turn that never got a result are the
 * ones running now.
 *
 * Without this the status line can only say "正在思考": the parser sets
 * `running` to false on every tool it reads and the result is what clears it,
 * never what sets it — so `currentStep` never finds a running block.
 */
export function markPendingToolsRunning(items: Item[]): Item[] {
  let turnId: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]?.turnId) {
      turnId = items[index]!.turnId;
      break;
    }
  }
  if (!turnId) return items;
  let changed = false;
  const next = items.map((item) => {
    if (item.kind !== 'assistant' || item.turnId !== turnId) return item;
    // `result` is written for every resolved tool, including one that returned
    // an empty string, so presence — not truthiness — marks it resolved.
    const pending = item.blocks.some((block) => block.kind === 'tool' && !('result' in block));
    if (!pending) return item;
    changed = true;
    return {
      ...item,
      blocks: item.blocks.map((block) =>
        block.kind === 'tool' && !('result' in block) ? { ...block, running: true } : block,
      ),
    };
  });
  return changed ? next : items;
}
