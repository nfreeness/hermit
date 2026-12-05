import {
  isKnownEffortLevel,
  type AgentInfo,
  type EffortLevel,
  type EffortOption,
  type ModelInfo,
  type SlashCommandInfo,
} from '@hermit/protocol';
import type { CapabilitiesPayload } from '../../agent/harness.js';
import { asObject, asString } from '../../json-guards.js';

/**
 * The runtime's model catalog, mapped to Hermit's capability payload.
 *
 * Commands and agents are empty on purpose: this runtime has no user-facing
 * slash-command list of its own and spawns no named agents, so reporting the
 * Claude Code lists here would make the pickers lie.
 *
 * Plan mode rides the runtime's experimental collaboration mode, so this
 * backend advertises it like any other permission mode; the run boundary
 * refuses only the modes the runtime does not list.
 */

interface ModelListClient {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
}

interface CodexModel {
  id?: string;
  model?: string;
  displayName?: string;
  description?: string;
  supportedReasoningEfforts?: unknown;
  defaultReasoningEffort?: string;
  supportsReasoningSummaries?: boolean;
  hidden?: boolean;
}

function effortLevels(value: unknown): EffortLevel[] {
  const levels: EffortLevel[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const record = asObject(raw);
    const level = asString(record?.reasoningEffort) ?? asString(raw);
    if (isKnownEffortLevel(level) && !levels.includes(level)) levels.push(level);
  }
  return levels;
}

/**
 * Every level the runtime declares, in its order. The id is sent back as-is;
 * `displayName` is the runtime's own label. Only the deprecated
 * `supportedEffortLevels` field is filtered to Hermit's known levels.
 */
function effortChoices(value: unknown): EffortOption[] {
  const options: EffortOption[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const record = asObject(raw);
    const id = asString(record?.reasoningEffort) ?? asString(raw);
    if (!id || options.some((option) => option.id === id)) continue;
    const label = asString(record?.displayName);
    options.push({ id, ...(label ? { label } : {}) });
  }
  return options;
}

/** Map the runtime's catalog entries. Exported for tests. */
export function mapCodexModels(raw: CodexModel[]): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.hidden === true) continue;
    const value = entry.id ?? entry.model;
    if (!value) continue;
    const hasEffortList = Array.isArray(entry.supportedReasoningEfforts);
    const levels = effortLevels(entry.supportedReasoningEfforts);
    const supportsEffort = hasEffortList ? levels.length > 0 : undefined;
    const defaultEffort = asString(entry.defaultReasoningEffort);
    models.push({
      value,
      displayName: entry.displayName ?? value,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.model && entry.model !== value ? { resolvedModel: entry.model } : {}),
      ...(hasEffortList ? { efforts: effortChoices(entry.supportedReasoningEfforts) } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(supportsEffort === undefined ? {} : { supportsEffort }),
      ...(levels.length > 0 ? { supportedEffortLevels: levels } : {}),
    });
  }
  return models;
}

function modelListOf(payload: unknown): { models: CodexModel[]; nextCursor?: string } {
  if (Array.isArray(payload)) return { models: payload as CodexModel[] };
  const record = asObject(payload);
  if (!record) return { models: [] };
  const list = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : Array.isArray(record.items)
        ? record.items
        : [];
  return {
    models: list as CodexModel[],
    ...(asString(record.nextCursor) ? { nextCursor: asString(record.nextCursor) } : {}),
  };
}

const MODEL_LIST_TIMEOUT_MS = 15_000;
const MAX_MODEL_PAGES = 10;

/**
 * Ask the runtime for its models. A process that is closing rejects; callers
 * treat that as "no fresh list" rather than failing the turn.
 */
export async function loadCodexCapabilities(client: ModelListClient): Promise<CapabilitiesPayload> {
  const models: ModelInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const response = await client.request('model/list', cursor ? { cursor } : {}, MODEL_LIST_TIMEOUT_MS);
    const parsed = modelListOf(response);
    models.push(...mapCodexModels(parsed.models));
    cursor = parsed.nextCursor;
    if (!cursor) break;
  }
  const commands: SlashCommandInfo[] = [];
  const agents: AgentInfo[] = [];
  return { models, commands, agents };
}
