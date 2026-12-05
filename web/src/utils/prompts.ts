import { t } from '@lingui/core/macro';
import type { AgentBackend, AgentBackendInfo } from '@hermit/protocol';
import { backendName, backendOf } from './backend';

/** One row in the prompt picker. Builtins are named by the backend that owns them. */
interface PromptChoice {
  id: string;
  name: string;
  description?: string;
}

/**
 * Builtin ids the UI can recognize before the server lists them, so a pick
 * restored from localStorage is not mistaken for a library prompt. Once the
 * list answers, only ids it declares count.
 */
const FALLBACK_KNOWN_BUILTIN_IDS = new Set(['claude_code', 'none', 'runtime_default']);

/**
 * The builtin ids a runtime declares; an unanswered list declares none.
 *
 * Guessing here would offer one runtime's presets to another: `/api/backends`
 * is the only source of `(id, backend)` truth, and the server rejects a pair it
 * did not declare. Callers that display the list, send a pick, or clear an
 * invalid one wait for the answer instead of assuming a baseline.
 */
function declaredBuiltinIds(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
): readonly string[] {
  if (!backends) return [];
  return backends.find((item) => item.backend === backendOf(backend))?.builtinPromptIds ?? [];
}

/**
 * Name and description for a builtin id. The id itself is the contract; an id
 * this build has no copy for is shown verbatim rather than hidden.
 */
function builtinCopy(id: string, backend: AgentBackend | null | undefined): { name: string; description?: string } {
  switch (id) {
    case 'claude_code':
    case 'runtime_default':
      // Both ids mean "the runtime's own default": Claude Code's preset and
      // Codex's no-instructions mode. The row or group already names the
      // runtime, so the label stays the same for every backend.
      return { name: t`内置默认`, description: t`与直接用 ${backendName(backend)} 时一致` };
    case 'none':
      return { name: t`最小提示`, description: t`只发送最小系统提示` };
    default:
      return { name: id };
  }
}

/**
 * The builtin prompts a runtime declares, in the order the server gave them.
 *
 * The list is the runtime's own declaration from `/api/backends`; the UI never
 * decides that a backend has Claude's preset or no preset at all. Labels are
 * looked up by id, and an id from a newer runtime falls back to the id.
 */
export function builtinPromptChoices(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
): PromptChoice[] {
  return declaredBuiltinIds(backends, backend).map((id) => ({ id, ...builtinCopy(id, backend) }));
}

/** The id a draft falls back to when that backend has no configured default. */
export function builtinPromptId(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
): string {
  return builtinPromptChoices(backends, backend)[0]?.id ?? 'none';
}

/**
 * Whether an id is a builtin of any runtime. Library prompts are opaque ids
 * (UUIDs), so a builtin id must not be looked up in, or deleted from, the
 * library.
 */
export function isBuiltinPromptId(backends: readonly AgentBackendInfo[] | null | undefined, id: string): boolean {
  if (!backends) return FALLBACK_KNOWN_BUILTIN_IDS.has(id);
  return backends.some((info) => (info.builtinPromptIds ?? []).includes(id));
}

/**
 * Whether a prompt pick may be sent to a runtime. Builtins are named by the
 * runtime that declares them, and the server validates `(id, backend)` —
 * sending `runtime_default` to Claude Code fails the run. Library prompts are
 * text with no runtime meaning, so they apply everywhere.
 *
 * Without an answered `/api/backends` a builtin cannot be verified, so it is
 * not sent: the caller omits the pick and lets the server resolve its own
 * default. Treating the gap as "Claude Code's preset" is what used to send a
 * Claude id to Codex on the first frame.
 */
export function promptAppliesToBackend(
  id: string,
  backend: AgentBackend | null | undefined,
  backends?: readonly AgentBackendInfo[] | null,
): boolean {
  if (!isBuiltinPromptId(backends, id)) return true;
  return declaredBuiltinIds(backends, backend).includes(id);
}

/**
 * Whether a draft's prompt pick can follow a runtime switch. A library prompt
 * is text with no runtime meaning and stays selected; a builtin belongs to the
 * runtime that declares it, so switching drops it and the new default applies.
 */
export function promptPickSurvivesBackendChange(
  id: string | undefined,
  backends: readonly AgentBackendInfo[] | null | undefined,
  prompts: readonly { id: string }[] | null | undefined,
): boolean {
  if (!id || isBuiltinPromptId(backends, id)) return false;
  // Before the library answers there is nothing to contradict the pick; the
  // draft's own validation clears it later if the prompt no longer exists.
  if (!prompts) return true;
  return prompts.some((prompt) => prompt.id === id);
}
