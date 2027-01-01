import { realpathSync } from 'node:fs';
import path from 'node:path';
import {
  AGENT_BACKENDS,
  type AgentBackend,
  type AgentInfo,
  type ModelInfo,
  type SkillRef,
  type SlashCommandInfo,
} from '@hermit/protocol';
import { CAPABILITIES_FILE, readJson, writeJsonAtomic } from '../config.js';
import { commandsFor } from './input.js';
import { hasInventorySource, peekInventorySkills } from './inventory.js';
import { allHarnesses, type Harness } from './registry.js';

/**
 * The model/command/agent lists every harness reports, cached per runtime and
 * directory.
 *
 * This module is the shared store, not a harness: a runtime's warm-up lives in
 * its own directory (Claude Code reads the SDK handshake, Codex asks a
 * one-shot app-server), and both write here through `setCapabilities`. Nothing
 * in the store imports a harness SDK, so a third runtime only adds its own
 * warm implementation and registration.
 *
 * Skills have two owners by design: Claude reports the runtime's invocable
 * names through its init handshake (stored here), while a backend with a
 * registered inventory source (Codex) reads the same store as the extension
 * page. `getCapabilities` asks the inventory first so both views never disagree.
 */

export interface CachedCapabilities {
  models: ModelInfo[];
  commands: SlashCommandInfo[];
  agents: AgentInfo[];
  /** Absent on a legacy entry or a runtime that has not reported skills yet. */
  skills?: SkillRef[];
  updatedAt: string;
}

type CacheFile = Record<string, CachedCapabilities>;

/** Current on-disk shape: a schema marker plus the bare map it replaced. */
const CACHE_SCHEMA = 3;

let memory: CacheFile | null = null;

/**
 * When an external settings write may have changed the model list. Kept in
 * memory: after a restart the next run's init refreshes the cache anyway, and a
 * persisted marker would only make the first project switch spawn a CLI.
 */
let staleAt = 0;

function load(): CacheFile {
  if (memory) return memory;
  const raw = readJson<unknown>(CAPABILITIES_FILE, {});
  const { entries, migrated } = normalizeCacheFile(raw);
  memory = entries;
  if (migrated) {
    // One write after an upgrade; a read-only or failing disk must not stop
    // the server from serving the list it just normalized.
    try {
      writeJsonAtomic(CAPABILITIES_FILE, { schema: CACHE_SCHEMA, entries });
    } catch {
      /* cache persistence is best effort */
    }
  }
  return memory;
}

/** Mark cached capabilities as possibly stale after an external settings write. */
export function markCapabilitiesStale(): void {
  staleAt = Date.now();
}

/** True when `cwd` has a cached list older than the last external settings write. */
export function capabilitiesAreStale(cwd: string, backend: AgentBackend = 'claude-code'): boolean {
  const entry = load()[cacheKey(cwd, backend)];
  return Boolean(entry) && staleAt > Date.parse(entry.updatedAt);
}

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Capabilities belong to a runtime and a directory, not to the directory
 * alone: two backends can list different models for the same project.
 */
function cacheKey(cwd: string, backend: AgentBackend): string {
  return `${backend}|${normalizeCwd(cwd)}`;
}

const BACKENDS = new Set<string>(AGENT_BACKENDS);

function splitKey(key: string): { backend: AgentBackend; cwd: string } | null {
  const separator = key.indexOf('|');
  if (separator < 0) return null;
  const backend = key.slice(0, separator);
  if (!BACKENDS.has(backend)) return null;
  return { backend: backend as AgentBackend, cwd: key.slice(separator + 1) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSkillRef(value: unknown): value is SkillRef {
  return isRecord(value) && typeof value.name === 'string' && value.name !== '';
}

/**
 * A cache entry written before `efforts` existed names its levels in the
 * deprecated fields. Map them once so readers have one shape; an explicit
 * empty list stays empty (the runtime reported none), while a model that never
 * reported anything keeps `efforts` absent.
 */
function migrateModel(value: unknown): ModelInfo | null {
  if (!isRecord(value) || typeof value.value !== 'string' || !value.value) return null;
  const model = { ...value } as unknown as ModelInfo;
  if (model.efforts === undefined) {
    // A runtime that explicitly said it supports no effort wins over a stale
    // level list beside it: the old build read the boolean first.
    if (model.supportsEffort === false) {
      model.efforts = [];
    } else if (Array.isArray(model.supportedEffortLevels)) {
      const levels = [...new Set(model.supportedEffortLevels)];
      model.efforts = levels.map((id) => ({ id, label: id }));
    }
  }
  return model;
}

function migrateEntry(value: unknown): CachedCapabilities | null {
  if (!isRecord(value)) return null;
  const models = Array.isArray(value.models)
    ? value.models.map(migrateModel).filter((model): model is ModelInfo => model !== null)
    : [];
  const commands = Array.isArray(value.commands)
    ? (value.commands.filter(
        (command) => isRecord(command) && typeof command.name === 'string' && command.name !== '',
      ) as unknown as SlashCommandInfo[])
    : [];
  const agents = Array.isArray(value.agents)
    ? (value.agents.filter(
        (agent) => isRecord(agent) && typeof agent.name === 'string' && agent.name !== '',
      ) as unknown as AgentInfo[])
    : [];
  const skills = Array.isArray(value.skills) ? value.skills.filter(isSkillRef) : undefined;
  return {
    models,
    commands,
    agents,
    ...(skills !== undefined ? { skills } : {}),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date(0).toISOString(),
  };
}

/**
 * Normalize both on-disk shapes into the current entry map. A key written
 * before per-backend caching is a plain directory and can only have come from
 * the Claude handshake. Unrecognized entries are dropped one by one: a corrupt
 * slot must not throw away the rest of the cache.
 */
export function normalizeCacheFile(raw: unknown): { entries: CacheFile; migrated: boolean } {
  const record = isRecord(raw) ? raw : null;
  const envelopeEntries = record && isRecord(record.entries) ? record.entries : null;
  const source: Record<string, unknown> = envelopeEntries ?? record ?? {};
  const entries: CacheFile = {};
  let migrated = Boolean(record && record.schema !== undefined && record.schema !== CACHE_SCHEMA);

  const put = (key: string, target: string, value: unknown): void => {
    const entry = migrateEntry(value);
    if (!entry) {
      migrated = true;
      return;
    }
    if (target !== key || JSON.stringify(entry) !== JSON.stringify(value)) migrated = true;
    if (Object.hasOwn(entries, target)) {
      // The per-backend key is newer and wins over a legacy directory-only
      // entry for the same slot.
      if (target !== key) migrated = true;
      return;
    }
    entries[target] = entry;
  };

  // Two passes so a legacy key never shadows the per-backend key beside it,
  // whichever order the file happened to serialize them in.
  for (const [key, value] of Object.entries(source)) {
    if (splitKey(key)) put(key, key, value);
  }
  for (const [key, value] of Object.entries(source)) {
    if (splitKey(key)) continue;
    if (!path.isAbsolute(key)) {
      migrated = true;
      continue;
    }
    put(key, `claude-code|${key}`, value);
  }
  if (!envelopeEntries && Object.keys(source).length > 0) migrated = true;
  return { entries, migrated };
}

export function getCapabilities(cwd: string, backend: AgentBackend = 'claude-code') {
  const entry = load()[cacheKey(cwd, backend)];
  const normalized = normalizeCwd(cwd);
  // A runtime with an inventory source (Codex) is read from that store; Claude
  // reports its invocable names in the init handshake and keeps them here.
  const skills = hasInventorySource(backend)
    ? (peekInventorySkills(backend, normalized) ?? entry?.skills)
    : entry?.skills;
  return {
    cwd: normalized,
    models: entry?.models ?? [],
    // Hermit's own executable actions are part of the panel's truth: a runtime
    // that reports no command list (Codex) still offers `/compact`.
    commands: commandsFor(backend, entry?.commands ?? []),
    agents: entry?.agents ?? [],
    ...(skills !== undefined ? { skills } : {}),
    updatedAt: entry?.updatedAt ?? null,
  };
}

/**
 * Re-reported catalog from a run's init handshake: keep probe-only capability
 * fields (Ultracode availability, default fast mode) learned by the warm probe
 * unless the new report carries its own value. Models the report dropped are
 * dropped; nothing outside the reported list is resurrected.
 */
export function mergeModelCapabilities(previous: readonly ModelInfo[], reported: readonly ModelInfo[]): ModelInfo[] {
  return reported.map((model) => {
    if (model.supportsUltracode !== undefined && model.defaultFastMode !== undefined) return model;
    const prior =
      previous.find((entry) => entry.value === model.value && entry.resolvedModel === model.resolvedModel) ??
      previous.find((entry) => entry.value === model.value);
    if (!prior) return model;
    const merged = { ...model };
    if (merged.supportsUltracode === undefined && prior.supportsUltracode !== undefined) {
      merged.supportsUltracode = prior.supportsUltracode;
    }
    if (merged.defaultFastMode === undefined && prior.defaultFastMode !== undefined) {
      merged.defaultFastMode = prior.defaultFastMode;
    }
    return merged;
  });
}

export function setCapabilities(
  cwd: string,
  models: ModelInfo[],
  commands: SlashCommandInfo[],
  agents: AgentInfo[],
  backend: AgentBackend,
  skills?: SkillRef[],
): CachedCapabilities {
  const key = cacheKey(cwd, backend);
  const previous = load()[key];
  const value: CachedCapabilities = {
    models,
    commands,
    agents,
    updatedAt: new Date().toISOString(),
  };
  // An omitted list means this report did not carry skills (for example a
  // `commands_changed` push); the previous list stays until a report replaces it.
  const effectiveSkills = skills ?? previous?.skills;
  if (effectiveSkills !== undefined) value.skills = effectiveSkills;
  const cache = load();
  cache[key] = value;
  try {
    writeJsonAtomic(CAPABILITIES_FILE, { schema: CACHE_SCHEMA, entries: cache });
  } catch {
    // Cache persistence is best effort.
  }
  return value;
}

/** Every cached list, keyed `${backend}|${cwd}` exactly like the client cache. */
export function allModelCaches(): Record<string, ModelInfo[]> {
  const out: Record<string, ModelInfo[]> = {};
  for (const [key, entry] of Object.entries(load())) {
    // The hello snapshot keeps one list per runtime and directory. Flattening
    // by cwd would hand a Codex session Claude Code's models (or the other way
    // around) whenever both are cached for one project.
    if (!splitKey(key)) continue;
    out[key] = entry.models ?? [];
  }
  return out;
}

/**
 * Warm every registered runtime for each project, one process at a time.
 *
 * Startup calls this so a new conversation's picker has both runtimes ready.
 * A runtime without a warm-up (or whose CLI is missing) is skipped; one
 * failure never stops another runtime or project. Callers that need a refresh
 * for one backend still use the capabilities endpoint, which warms only the
 * requested runtime.
 */
export async function warmAllCapabilities(
  cwds: readonly string[],
  harnesses: readonly Harness[] = allHarnesses(),
): Promise<void> {
  const seen = new Set<string>();
  for (const cwd of cwds) {
    const key = normalizeCwd(cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const harness of harnesses) {
      if (!harness.warmCapabilities) continue;
      try {
        if (!harness.availability().available) continue;
        await harness.warmCapabilities(key);
      } catch {
        // A warm-up is an optimization: the picker's own request retries it.
      }
    }
  }
}
