/**
 * The parent a rollout names when it belongs to a subagent thread.
 *
 * Current rollouts put `parent_thread_id` at the top of `session_meta`;
 * earlier ones nest it under `source.subagent.thread_spawn`. Both spellings
 * appear in the corpus, so every reader (session list, subagent panel, cost
 * ledger) resolves the parent the same way instead of growing its own rule.
 */
export function parentThreadIdOf(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  const direct = str(payload.parent_thread_id) ?? str(payload.parentThreadId);
  if (direct) return direct;
  const source = rec(payload.source);
  const spawn = rec(rec(source?.subagent)?.thread_spawn) ?? rec(rec(source?.subagent)?.threadSpawn);
  return str(spawn?.parent_thread_id) ?? str(spawn?.parentThreadId);
}

function rec(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
