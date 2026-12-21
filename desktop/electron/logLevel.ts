/**
 * Log-level directive parser for the desktop shell.
 *
 * The shell runs as its own process and does not depend on the server's
 * protocol package; this module mirrors the server parser with the shell's
 * own `desktop` module added to the accepted scopes. `tests/unit/logLevelParity.test.ts`
 * keeps the two parsers in lockstep.
 */

export const DESKTOP_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type DesktopLogLevel = (typeof DESKTOP_LOG_LEVELS)[number];

export const DESKTOP_LOG_SCOPES = [
  'server',
  'ws',
  'http',
  'run',
  'terminal',
  'state',
  'costs',
  'read-model',
  'client',
  'desktop',
] as const;

export const MAX_DESKTOP_LOG_DIRECTIVES = 32;

export interface DesktopLogLevelState {
  default: DesktopLogLevel;
  modules: Record<string, DesktopLogLevel>;
}

export interface ParsedDesktopLogLevelSpec {
  config: DesktopLogLevelState;
  warnings: string[];
}

function isDesktopLogLevel(value: string): value is DesktopLogLevel {
  return (DESKTOP_LOG_LEVELS as readonly string[]).includes(value);
}

function clip(text: string): string {
  return text.length > 200 ? text.slice(0, 200) : text;
}

export function parseLogLevelSpec(raw: string): ParsedDesktopLogLevelSpec {
  const config: DesktopLogLevelState = { default: 'info', modules: {} };
  const warnings: string[] = [];
  let counted = 0;
  let dropped = 0;
  for (const part of raw.split(',')) {
    const directive = part.trim();
    if (!directive) continue;
    if (counted >= MAX_DESKTOP_LOG_DIRECTIVES) {
      dropped += 1;
      continue;
    }
    counted += 1;
    const shown = clip(directive);
    const equals = directive.indexOf('=');
    if (equals < 0) {
      const level = directive.toLowerCase();
      if (isDesktopLogLevel(level)) config.default = level;
      else warnings.push(clip(`忽略日志指令 "${shown}"：无效级别`));
      continue;
    }
    const scope = directive.slice(0, equals).trim().toLowerCase();
    const level = directive
      .slice(equals + 1)
      .trim()
      .toLowerCase();
    if (!(DESKTOP_LOG_SCOPES as readonly string[]).includes(scope)) {
      warnings.push(clip(`忽略日志指令 "${shown}"：未知模块`));
      continue;
    }
    if (!isDesktopLogLevel(level)) {
      warnings.push(clip(`忽略日志指令 "${shown}"：无效级别`));
      continue;
    }
    config.modules[scope] = level;
  }
  if (dropped > 0) {
    warnings.push(clip(`日志指令超过 ${MAX_DESKTOP_LOG_DIRECTIVES} 条，忽略其余 ${dropped} 条`));
  }
  return { config, warnings };
}
