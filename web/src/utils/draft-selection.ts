import type { AgentBackend, ModelInfo, Preferences } from '@hermit/protocol';
import { effortControl, isDefaultModelEntry, modelDefaultEffort } from './effort.js';
import { findModel } from './model-match.js';
import { supportsFastMode, supportsUltracode } from './model-options.js';

interface BackendAvailability {
  backend: AgentBackend;
  available: boolean;
}

/**
 * The runtime a new draft starts on: the account's last created runtime when
 * this machine can still run it, otherwise the first available one. Before the
 * runtime list is known the caller should not ask.
 */
export function resolveDraftBackend(
  preferences: Preferences | null | undefined,
  backends: readonly BackendAvailability[],
): AgentBackend {
  const last = preferences?.lastBackend;
  const available = backends.filter((info) => info.available).map((info) => info.backend);
  if (last && available.includes(last)) return last;
  if (available.length > 0) return available[0] as AgentBackend;
  return last ?? 'claude-code';
}

/** The first model still offered, or none when the remembered one disappeared. */
function validModel(candidate: string | null | undefined, models: readonly ModelInfo[]): string | null {
  return findModel(models, candidate)?.value ?? null;
}

/**
 * The model and effort a new draft starts from. Account memory is per runtime
 * and holds intent, so a value the runtime no longer offers must not be sent:
 * the model falls back to the account default, the effort to the model's
 * declared default, and then to no explicit choice.
 */
export function resolveDraftSelection(
  preferences: Preferences | null | undefined,
  backend: AgentBackend,
  models: readonly ModelInfo[],
): { model: string | null; effort: string | null; fastMode?: boolean; ultracode?: boolean } {
  const stored = preferences?.lastSelection?.[backend];
  // Older servers persisted one selection for Claude Code only; read it when
  // the per-runtime map is absent, never as another runtime's memory.
  const legacy: {
    model: string | null;
    effort: string | null;
    fastMode?: boolean | null;
    ultracode?: boolean | null;
  } | null =
    backend === 'claude-code' && !stored && preferences
      ? { model: preferences.lastModel ?? null, effort: preferences.lastEffort ?? null }
      : null;
  const selection = stored ?? legacy;
  const model = validModel(selection?.model, models) ?? validModel(preferences?.defaultModel, models) ?? null;
  // No explicit model means the runtime's own default, whose catalog row
  // declares the levels the picker shows. Validate the remembered level
  // against that row instead of treating the absent model as unreported.
  const modelInfo = model ? findModel(models, model) : models.find(isDefaultModelEntry);
  const preferred = selection?.effort ?? null;
  const { kind, levels } = effortControl(modelInfo ?? null);
  const reported = kind === 'single' || kind === 'segments' || kind === 'slider' || kind === 'select';
  // An unreported model cannot validate the remembered level, so it is not
  // sent; the runtime's own default applies. An explicit level survives only
  // when the model declares it.
  const effort = reported
    ? preferred && levels.includes(preferred)
      ? preferred
      : modelDefaultEffort(modelInfo, levels)
    : null;
  const rememberedFastMode =
    supportsFastMode(modelInfo) && typeof selection?.fastMode === 'boolean' ? selection.fastMode : undefined;
  const rememberedUltracode =
    supportsUltracode(modelInfo) && typeof selection?.ultracode === 'boolean' ? selection.ultracode : undefined;
  return {
    model,
    effort,
    ...(rememberedFastMode !== undefined ? { fastMode: rememberedFastMode } : {}),
    ...(rememberedUltracode !== undefined ? { ultracode: rememberedUltracode } : {}),
  };
}
