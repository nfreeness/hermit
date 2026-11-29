import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  isEffortLevel,
  type AgentInfo,
  type EffortLevel,
  type ModelInfo,
  type SlashCommandInfo,
} from '@hermit/protocol';
import { CAPABILITIES_FILE, readJson, writeJsonAtomic } from '../config.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';

interface CachedCapabilities {
  models: ModelInfo[];
  commands: SlashCommandInfo[];
  agents: AgentInfo[];
  updatedAt: string;
}

type CacheFile = Record<string, CachedCapabilities>;

let memory: CacheFile | null = null;

/**
 * When an external settings write may have changed the model list. Kept in
 * memory: after a restart the next run's init refreshes the cache anyway, and a
 * persisted marker would only make the first project switch spawn a CLI.
 */
let staleAt = 0;

function load(): CacheFile {
  if (memory) return memory;
  const value = readJson<CacheFile>(CAPABILITIES_FILE, {});
  memory = value && typeof value === 'object' ? value : {};
  return memory;
}

/** Mark cached capabilities as possibly stale after an external settings write. */
export function markCapabilitiesStale(): void {
  staleAt = Date.now();
}

/** True when `cwd` has a cached list older than the last external settings write. */
export function capabilitiesAreStale(cwd: string): boolean {
  const entry = load()[normalizeCwd(cwd)];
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

function publicModels(): Record<string, ModelInfo[]> {
  const out: Record<string, ModelInfo[]> = {};
  for (const [cwd, entry] of Object.entries(load())) out[cwd] = entry.models ?? [];
  return out;
}

export function getCapabilities(cwd: string) {
  const entry = load()[normalizeCwd(cwd)];
  return {
    cwd: normalizeCwd(cwd),
    models: entry?.models ?? [],
    commands: entry?.commands ?? [],
    agents: entry?.agents ?? [],
    updatedAt: entry?.updatedAt ?? null,
  };
}

export function setCapabilities(
  cwd: string,
  models: ModelInfo[],
  commands: SlashCommandInfo[],
  agents: AgentInfo[],
): CachedCapabilities {
  const key = normalizeCwd(cwd);
  const value: CachedCapabilities = {
    models,
    commands,
    agents,
    updatedAt: new Date().toISOString(),
  };
  const cache = load();
  const previous = cache[key];
  const changed =
    !previous ||
    JSON.stringify(previous.models) !== JSON.stringify(value.models) ||
    JSON.stringify(previous.commands) !== JSON.stringify(value.commands);
  cache[key] = value;
  try {
    writeJsonAtomic(CAPABILITIES_FILE, cache);
  } catch {
    // Cache persistence is best effort.
  }
  return { ...value, changed } as CachedCapabilities & { changed: boolean };
}

export function allModelCaches(): Record<string, ModelInfo[]> {
  return publicModels();
}

const warmInflight = new Map<string, Promise<CachedCapabilities | null>>();

/**
 * Ask Claude Code for its model/command list without sending a real turn.
 * The SDK only exposes these after `initialize`, so start a query with an
 * empty prompt, read the handshake, then close it.
 */
export function warmCapabilities(cwd: string, timeoutMs = 20_000): Promise<CachedCapabilities | null> {
  const key = normalizeCwd(cwd);
  // A project's folder can be gone while its transcripts remain; spawning the
  // CLI there would fail, and the model list is per-project anyway.
  try {
    if (!statSync(key).isDirectory()) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  const existing = warmInflight.get(key);
  if (existing) return existing;
  const task = (async () => {
    let stream: ReturnType<typeof query> | null = null;
    try {
      const empty = (async function* () {
        /* no input: initialization only */
      })() as unknown as Parameters<typeof query>[0]['prompt'];
      stream = query({
        prompt: empty,
        options: {
          cwd: key,
          permissionMode: 'default',
          tools: { type: 'preset', preset: 'claude_code' },
          // Warm-up processes are registered like runs so a crash leaves no
          // orphaned CLI behind.
          spawnClaudeCodeProcess: createClaudeSpawner({
            runId: 'warmup',
            sessionId: 'warmup',
          }),
          ...(process.env.CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.CLAUDE_BIN } : {}),
        },
      });
      const payload = (await Promise.race([
        stream.initializationResult(),
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ])) as {
        models?: unknown[];
        commands?: unknown[];
        agents?: unknown[];
      } | null;
      if (!payload) return null;
      const mapped = mapSdkCapabilities(payload);
      setCapabilities(key, mapped.models, mapped.commands, mapped.agents);
      return {
        ...mapped,
        updatedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      try {
        (stream as unknown as { close?: () => void } | null)?.close?.();
      } catch {
        /* ignore */
      }
    }
  })().finally(() => {
    warmInflight.delete(key);
  });
  warmInflight.set(key, task);
  return task;
}

/** Map the SDK's initialization payload into protocol types. */
export function mapSdkCapabilities(payload: { models?: unknown[]; commands?: unknown[]; agents?: unknown[] }): {
  models: ModelInfo[];
  commands: SlashCommandInfo[];
  agents: AgentInfo[];
} {
  const models: ModelInfo[] = [];
  for (const raw of payload.models ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const model = raw as Record<string, unknown>;
    if (typeof model.value !== 'string' || !model.value) continue;
    models.push({
      value: model.value,
      displayName: typeof model.displayName === 'string' ? model.displayName : model.value,
      ...(typeof model.description === 'string' ? { description: model.description } : {}),
      ...(typeof model.resolvedModel === 'string' ? { resolvedModel: model.resolvedModel } : {}),
      ...(model.supportsEffort === true
        ? { supportsEffort: true }
        : model.supportsEffort === false
          ? { supportsEffort: false }
          : {}),
      ...(Array.isArray(model.supportedEffortLevels)
        ? {
            supportedEffortLevels: [
              ...new Set(model.supportedEffortLevels.filter((level): level is EffortLevel => isEffortLevel(level))),
            ],
          }
        : {}),
      ...(model.supportsAdaptiveThinking === true
        ? { supportsAdaptiveThinking: true }
        : model.supportsAdaptiveThinking === false
          ? { supportsAdaptiveThinking: false }
          : {}),
      ...(model.supportsFastMode === true ? { supportsFastMode: true } : {}),
      ...(model.supportsAutoMode === true ? { supportsAutoMode: true } : {}),
    });
  }

  const commands: SlashCommandInfo[] = [];
  for (const raw of payload.commands ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const command = raw as Record<string, unknown>;
    if (typeof command.name !== 'string' || !command.name) continue;
    const aliases = Array.isArray(command.aliases)
      ? [...new Set(command.aliases.filter((alias): alias is string => typeof alias === 'string' && alias !== ''))]
      : [];
    commands.push({
      name: command.name,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(typeof command.description === 'string' ? { description: command.description } : {}),
      ...(typeof command.argumentHint === 'string' && command.argumentHint
        ? { argumentHint: command.argumentHint }
        : {}),
      ...(command.builtin === true ? { source: 'builtin' } : {}),
    });
  }

  const agents: AgentInfo[] = [];
  for (const raw of payload.agents ?? []) {
    if (!raw || typeof raw !== 'object') continue;
    const agent = raw as Record<string, unknown>;
    if (typeof agent.name !== 'string' || !agent.name) continue;
    agents.push({
      name: agent.name,
      ...(typeof agent.description === 'string' ? { description: agent.description } : {}),
      ...(typeof agent.model === 'string' ? { source: agent.model } : {}),
    });
  }

  return { models, commands, agents };
}
