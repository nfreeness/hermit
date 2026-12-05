import { AGENT_BACKENDS, type AgentBackend, type ShortcutPatch } from '@hermit/protocol';
import { normalizeShortcuts } from '../config.js';

/**
 * Shape checks for the preferences PATCH bodies that are more than a value
 * copy. They live here so they can be unit-tested without an HTTP round trip;
 * the router only decides what to do with the parsed result.
 */

function parseDefaultPromptsPatch(
  value: unknown,
  field = 'defaultSystemPromptIdsPatch',
): { patch: Partial<Record<AgentBackend, string | null>> } | { error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: `${field} 必须是对象` };
  }
  const patch: Partial<Record<AgentBackend, string | null>> = {};
  for (const [backend, id] of Object.entries(value as Record<string, unknown>)) {
    if (!(AGENT_BACKENDS as readonly string[]).includes(backend)) return { error: `未知的 backend ${backend}` };
    if (id === null) {
      patch[backend as AgentBackend] = null;
      continue;
    }
    if (typeof id !== 'string' || !id.trim() || id.length > 200) {
      return { error: '系统提示词 id 必须是字符串或 null' };
    }
    patch[backend as AgentBackend] = id.trim();
  }
  return { patch };
}

/**
 * The two write shapes cannot be mixed: `defaultSystemPromptIds` replaces the
 * whole map (as it does in `applyPreferencesPatch`), while
 * `defaultSystemPromptIdsPatch` merges per backend. Treating the full map as a
 * merge would make `{}` a no-op and silently keep a default the caller tried
 * to clear.
 */
export function parseDefaultsBody(
  body: unknown,
): { patch: Partial<Record<AgentBackend, string | null>> } | { error: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const hasFull = Object.hasOwn(record, 'defaultSystemPromptIds');
  const hasPatch = Object.hasOwn(record, 'defaultSystemPromptIdsPatch');
  if (hasFull && hasPatch) {
    return { error: 'defaultSystemPromptIds 与 defaultSystemPromptIdsPatch 不能同时提供' };
  }
  if (hasFull) {
    const parsed = parseDefaultPromptsPatch(record.defaultSystemPromptIds, 'defaultSystemPromptIds');
    if ('error' in parsed) return parsed;
    // 整体替换：没写的后端回到内置默认，而不是保留旧值。
    const patch: Partial<Record<AgentBackend, string | null>> = {};
    for (const backend of AGENT_BACKENDS) patch[backend] = parsed.patch[backend] ?? null;
    return { patch };
  }
  if (hasPatch) {
    const parsed = parseDefaultPromptsPatch(record.defaultSystemPromptIdsPatch, 'defaultSystemPromptIdsPatch');
    return 'error' in parsed ? parsed : { patch: parsed.patch };
  }
  return null;
}

/**
 * Validate an explicit shortcut edit. Only one of `set`, `replaceAll` and
 * `clearAll` may appear: accepting two would make the merge order decide the
 * result, which is the ambiguity this protocol exists to remove.
 */
export function parseShortcutPatch(body: unknown): { patch: ShortcutPatch } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'shortcutsPatch 必须是对象' };
  }
  const input = body as Record<string, unknown>;
  const allowed = new Set(['set', 'remove', 'replaceAll', 'clearAll']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return { error: `shortcutsPatch 包含未知字段 ${key}` };
  }
  const operations = [
    input.set !== undefined ? 'set' : null,
    input.replaceAll !== undefined ? 'replaceAll' : null,
    input.clearAll === true ? 'clearAll' : null,
  ].filter((key): key is string => key !== null);
  if (operations.length > 1) {
    return { error: 'shortcutsPatch 的 set、replaceAll、clearAll 只能提交一个' };
  }
  // `replaceAll`/`clearAll` define the whole outcome; a remove next to them
  // would be silently ignored by the merge, which is worse than a 400.
  if (input.remove !== undefined && (input.replaceAll !== undefined || input.clearAll === true)) {
    return { error: 'shortcutsPatch 的 remove 不能与 replaceAll 或 clearAll 同时提交' };
  }
  for (const key of ['set', 'replaceAll'] as const) {
    const value = input[key];
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) {
      return { error: `shortcutsPatch.${key} 必须是对象` };
    }
  }
  if (input.clearAll !== undefined && typeof input.clearAll !== 'boolean') {
    return { error: 'shortcutsPatch.clearAll 必须是布尔值' };
  }
  if (
    input.remove !== undefined &&
    (!Array.isArray(input.remove) || input.remove.some((id) => typeof id !== 'string'))
  ) {
    return { error: 'shortcutsPatch.remove 必须是字符串数组' };
  }

  const patch: ShortcutPatch = {};
  if (input.set !== undefined) patch.set = normalizeShortcuts(input.set);
  if (input.replaceAll !== undefined) patch.replaceAll = normalizeShortcuts(input.replaceAll);
  if (input.remove !== undefined) patch.remove = input.remove as string[];
  if (input.clearAll !== undefined) patch.clearAll = input.clearAll as boolean;
  return { patch };
}
