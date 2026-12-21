/**
 * Log-level baseline and runtime overrides.
 *
 * Baseline precedence: `HERMIT_LOG_LEVEL` (read once at startup, ignores the
 * file) > `STATE_DIR/logs/config.json` > built-in `info`. A runtime override
 * set through the diagnostics API lives only in memory, can target a subset of
 * modules, and expires on its own timer so a temporary diagnostic switch
 * cannot be left on forever.
 */

import { readFileSync } from 'node:fs';
import {
  LOG_SCOPES,
  parseLogLevelSpec,
  type LogLevelBase,
  type LogLevelOverride,
  type LogLevelSource,
  type LogLevelStatus,
  type ServerLogLevel,
} from '@hermit/protocol';
import { LOG_CONFIG_FILE } from '../config.js';
import { isLogLevel } from './logger.js';

export const DEFAULT_OVERRIDE_TTL_SECONDS = 900;
export const MIN_OVERRIDE_TTL_SECONDS = 30;
export const MAX_OVERRIDE_TTL_SECONDS = 3600;

/** Low-noise preset behind the diagnostics toggle when no scope is chosen. */
export const DEFAULT_DIAGNOSTIC_MODULES: Record<string, ServerLogLevel> = {
  ws: 'debug',
  run: 'debug',
  client: 'debug',
};

const MAX_WARNING_LENGTH = 200;

export interface LoadLogLevelBaselineOptions {
  env?: string;
  file?: string;
}

export interface LoadLogLevelBaselineResult {
  base: LogLevelBase;
  warnings: string[];
}

function clipWarning(text: string): string {
  return text.length > MAX_WARNING_LENGTH ? text.slice(0, MAX_WARNING_LENGTH) : text;
}

function fallbackBase(source: LogLevelSource): LogLevelBase {
  return { source, default: 'info', modules: {} };
}

function normalizeLevel(value: unknown): ServerLogLevel | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return isLogLevel(normalized) ? normalized : null;
}

function parseFileBaseline(text: string): LoadLogLevelBaselineResult {
  const warnings: string[] = [];
  const failed = (): LoadLogLevelBaselineResult => ({
    base: fallbackBase('file'),
    warnings: warnings.map(clipWarning),
  });

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    warnings.push(`日志配置文件不是有效 JSON：${error instanceof Error ? error.message : String(error)}`);
    return failed();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('日志配置文件必须是 JSON 对象');
    return failed();
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    warnings.push(`不支持的日志配置版本：${String(record.version)}`);
  }

  let defaultLevel: ServerLogLevel | null = null;
  if (record.default === undefined) {
    warnings.push('日志配置缺少 default');
  } else {
    defaultLevel = normalizeLevel(record.default);
    if (!defaultLevel) warnings.push(`无效的默认日志级别：${String(record.default)}`);
  }

  const modules: Record<string, ServerLogLevel> = {};
  if (record.modules !== undefined) {
    if (!record.modules || typeof record.modules !== 'object' || Array.isArray(record.modules)) {
      warnings.push('日志配置的 modules 必须是对象');
    } else {
      for (const [key, value] of Object.entries(record.modules as Record<string, unknown>)) {
        const scope = key.trim().toLowerCase();
        if (!(LOG_SCOPES as readonly string[]).includes(scope)) {
          warnings.push(`未知日志模块：${key}`);
          continue;
        }
        const level = normalizeLevel(value);
        if (!level) {
          warnings.push(`模块 ${scope} 的日志级别无效：${String(value)}`);
          continue;
        }
        modules[scope] = level;
      }
    }
  }
  if (warnings.length > 0) return failed();
  return {
    base: { source: 'file', default: defaultLevel ?? 'info', modules },
    warnings: [],
  };
}

export function loadLogLevelBaseline(options: LoadLogLevelBaselineOptions = {}): LoadLogLevelBaselineResult {
  const envValue = options.env ?? process.env.HERMIT_LOG_LEVEL;
  if (typeof envValue === 'string' && envValue.trim() !== '') {
    const parsed = parseLogLevelSpec(envValue);
    return {
      base: { source: 'env', default: parsed.config.default, modules: parsed.config.modules },
      warnings: parsed.warnings,
    };
  }
  const file = options.file ?? LOG_CONFIG_FILE;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { base: fallbackBase('default'), warnings: [] };
    return {
      base: fallbackBase('file'),
      warnings: [clipWarning(`无法读取日志配置文件：${error instanceof Error ? error.message : String(error)}`)],
    };
  }
  return parseFileBaseline(text);
}

export interface LogLevelChangeEvent {
  reason: 'diagnostic' | 'reset' | 'expired';
  base: LogLevelBase;
  override: LogLevelOverride | null;
}

export interface LogLevelOverrideInput {
  default?: ServerLogLevel;
  modules?: Record<string, ServerLogLevel>;
  ttlSeconds?: number;
}

export interface LogLevelControllerOptions {
  base?: LogLevelBase;
  now?: () => number;
  defaultTtlSeconds?: number;
  onChange?: (event: LogLevelChangeEvent) => void;
}

export class LogLevelController {
  private readonly baseConfig: LogLevelBase;
  private readonly now: () => number;
  private readonly defaultTtlSeconds: number;
  private onChange: ((event: LogLevelChangeEvent) => void) | undefined;
  private overrideValue: LogLevelOverride | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: LogLevelControllerOptions = {}) {
    this.baseConfig = options.base ?? fallbackBase('default');
    this.now = options.now ?? Date.now;
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_OVERRIDE_TTL_SECONDS;
    this.onChange = options.onChange;
  }

  get base(): LogLevelBase {
    return {
      source: this.baseConfig.source,
      default: this.baseConfig.default,
      modules: { ...this.baseConfig.modules },
    };
  }

  setOnChange(handler: ((event: LogLevelChangeEvent) => void) | undefined): void {
    this.onChange = handler;
  }

  /** override module > override default > base module > base default. */
  effective(scope: string): ServerLogLevel {
    const override = this.overrideValue;
    if (override) {
      const moduleLevel = override.modules[scope];
      if (moduleLevel) return moduleLevel;
      if (override.default) return override.default;
    }
    const baseModule = this.baseConfig.modules[scope];
    if (baseModule) return baseModule;
    return this.baseConfig.default;
  }

  getStatus(): LogLevelStatus {
    const base = this.base;
    const override: LogLevelOverride | null = this.overrideValue
      ? {
          ...(this.overrideValue.default ? { default: this.overrideValue.default } : {}),
          modules: { ...this.overrideValue.modules },
          expiresAt: this.overrideValue.expiresAt,
        }
      : null;
    const effectiveDefault = override?.default ?? base.default;
    const effectiveModules: Record<string, ServerLogLevel> = {};
    for (const scope of LOG_SCOPES) {
      const level = this.effective(scope);
      if (level !== effectiveDefault) effectiveModules[scope] = level;
    }
    return { base, override, effective: { default: effectiveDefault, modules: effectiveModules } };
  }

  setOverride(input: LogLevelOverrideInput): LogLevelStatus {
    const ttl = input.ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isInteger(ttl) || ttl < MIN_OVERRIDE_TTL_SECONDS || ttl > MAX_OVERRIDE_TTL_SECONDS) {
      throw new RangeError(`ttlSeconds 必须是 ${MIN_OVERRIDE_TTL_SECONDS}–${MAX_OVERRIDE_TTL_SECONDS} 之间的整数`);
    }
    const override: LogLevelOverride = {
      ...(input.default ? { default: input.default } : {}),
      modules: { ...(input.modules ?? {}) },
      expiresAt: new Date(this.now() + ttl * 1000).toISOString(),
    };
    this.clearTimer();
    this.overrideValue = override;
    const timer = setTimeout(() => {
      if (this.overrideValue !== override) return;
      this.overrideValue = null;
      this.timer = null;
      this.emit('expired');
    }, ttl * 1000);
    (timer as { unref?: () => void }).unref?.();
    this.timer = timer;
    this.emit('diagnostic');
    return this.getStatus();
  }

  clearOverride(): LogLevelStatus {
    this.clearTimer();
    this.overrideValue = null;
    this.emit('reset');
    return this.getStatus();
  }

  dispose(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private emit(reason: LogLevelChangeEvent['reason']): void {
    if (!this.onChange) return;
    try {
      this.onChange({
        reason,
        base: this.base,
        override: this.overrideValue
          ? {
              ...(this.overrideValue.default ? { default: this.overrideValue.default } : {}),
              modules: { ...this.overrideValue.modules },
              expiresAt: this.overrideValue.expiresAt,
            }
          : null,
      });
    } catch {
      /* diagnostics must never break level control */
    }
  }
}

const initialBaseline = loadLogLevelBaseline();

/** Startup warnings from the baseline source, for `log_config_invalid`. */
export const logLevelInitialWarnings: string[] = initialBaseline.warnings;

export const logLevelController = new LogLevelController({ base: initialBaseline.base });

export function getLogLevelStatus(): LogLevelStatus {
  return logLevelController.getStatus();
}

export function setLogLevelOverride(input: LogLevelOverrideInput): LogLevelStatus {
  return logLevelController.setOverride(input);
}

export function clearLogLevelOverride(): LogLevelStatus {
  return logLevelController.clearOverride();
}
