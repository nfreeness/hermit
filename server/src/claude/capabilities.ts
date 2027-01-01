import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  isKnownEffortLevel,
  type AgentInfo,
  type ModelInfo,
  type SkillRef,
  type SlashCommandInfo,
} from '@hermit/protocol';
import {
  getCapabilities,
  mergeModelCapabilities,
  setCapabilities,
  type CachedCapabilities,
} from '../agent/capabilities.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';

/**
 * Claude Code's side of the capability cache: the SDK handshake that reports
 * models, commands and agents without running a real turn. The cache itself is
 * shared and backend-agnostic (`agent/capabilities.ts`).
 *
 * Skills are different: the init handshake is what says which names the runtime
 * actually loaded, and the extension page's file scan is a separate management
 * view. Both project to `SkillRef`; the name is the cross identifier (the file
 * view also has the path). A warm-up has no init message to read, so it reports
 * no skills and the cache keeps the previous run's list.
 */

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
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
    let releaseInput: (() => void) | undefined;
    try {
      // Keep the input stream open until the optional probe finishes: in
      // streaming mode a closed input ends the control channel.
      const keepOpen = new Promise<void>((resolve) => {
        releaseInput = resolve;
      });
      const empty = (async function* () {
        await keepOpen;
        yield* [];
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
      await probeModelOptions(stream, mapped.models);
      const models = mergeModelCapabilities(getCapabilities(key, 'claude-code').models, mapped.models);
      setCapabilities(key, models, mapped.commands, mapped.agents, 'claude-code');
      return {
        ...mapped,
        models,
        updatedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      releaseInput?.();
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

interface OptionProbeStream {
  setModel?: (model: string) => Promise<void>;
  getSettings?: () => Promise<{
    applied?: { ultracodeAvailable?: unknown } | null;
    effective?: { fastMode?: unknown } | null;
  } | null>;
}

/**
 * The init model list exposes fast mode as a per-model flag but not Ultracode.
 * The runtime's own `ultracodeAvailable` is the authority for whether the
 * control should be offered, so ask it once per model on this warm, input-less
 * query. A failed probe leaves the capability unknown; the picker then keeps
 * the control hidden rather than guessing.
 */
async function probeModelOptions(stream: unknown, models: ModelInfo[]): Promise<void> {
  const probe = stream as OptionProbeStream;
  if (typeof probe.setModel !== 'function' || typeof probe.getSettings !== 'function') return;
  const setModel = probe.setModel.bind(stream);
  const getSettings = probe.getSettings.bind(stream);
  const deadline = Date.now() + 4000;
  const limited = async <T>(task: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error('option_probe_timeout')), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  for (const model of models) {
    if (deadline - Date.now() <= 0) break;
    try {
      await limited(setModel(model.value), Math.max(1, deadline - Date.now()));
      if (deadline - Date.now() <= 0) break;
      const settings = await limited(getSettings(), Math.max(1, deadline - Date.now()));
      const available = settings?.applied?.ultracodeAvailable;
      if (typeof available === 'boolean') model.supportsUltracode = available;
      // What the CLI resolves on its own when Hermit sends no override; the
      // picker shows this so a "standard" label always matches what runs.
      const effective = settings?.effective;
      if (effective && typeof effective === 'object') model.defaultFastMode = effective.fastMode === true;
    } catch {
      /* leave this model's capability unknown */
    }
  }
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
    // The runtime's list is authoritative and unfiltered for `efforts`; the
    // deprecated field keeps Hermit's known levels for clients that predate
    // it. Both preserve the reported order and drop duplicates.
    const reportedEfforts = Array.isArray(model.supportedEffortLevels)
      ? [
          ...new Set(
            model.supportedEffortLevels.filter((level): level is string => typeof level === 'string' && level !== ''),
          ),
        ]
      : null;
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
      ...(reportedEfforts ? { efforts: reportedEfforts.map((id) => ({ id, label: id })) } : {}),
      ...(reportedEfforts ? { supportedEffortLevels: reportedEfforts.filter(isKnownEffortLevel) } : {}),
      ...(model.supportsAdaptiveThinking === true
        ? { supportsAdaptiveThinking: true }
        : model.supportsAdaptiveThinking === false
          ? { supportsAdaptiveThinking: false }
          : {}),
      ...(model.supportsFastMode === true ? { supportsFastMode: true } : {}),
      ...(model.supportsUltracode === true
        ? { supportsUltracode: true }
        : model.supportsUltracode === false
          ? { supportsUltracode: false }
          : {}),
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

/**
 * The runtime's init skills, projected to the protocol-core shape. The init
 * message lists canonical names only; the extension scan supplies descriptions
 * and paths, and the shared name is the cross identifier.
 */
export function mapSkillNames(names: readonly unknown[]): SkillRef[] {
  const seen = new Set<string>();
  const skills: SkillRef[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name || seen.has(name)) continue;
    seen.add(name);
    skills.push({ name, source: 'runtime', enabled: true, userInvocable: true, modelInvocable: true });
  }
  return skills;
}
