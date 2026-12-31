/**
 * P0 protocol v2 test switch.
 *
 * Default off: the server emits no new protocol fields, does not advertise
 * capabilities introduced after epoch 1, and keeps the 0.2.4 capability parser
 * (limit 16, whitelist only). Tests opt in with one boolean environment
 * variable; anything other than an explicit true/false value is treated as off
 * and logged once per value with the stable `feature_flag_invalid` event.
 */
import type { Logger } from './logging/logger.js';
import { createLogger } from './logging/index.js';
import { parseBooleanFlag, PROTOCOL_V2_ENV } from './feature-flags.js';

export { PROTOCOL_V2_ENV };

let warnedValue: string | null = null;

export function protocolV2Enabled(log?: Logger, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PROTOCOL_V2_ENV];
  const parsed = parseBooleanFlag(raw);
  if (parsed.enabled) return true;
  if (raw !== undefined && parsed.invalidValue !== undefined && warnedValue !== raw) {
    warnedValue = raw;
    try {
      (log ?? createLogger({}, 'server')).warn('feature_flag_invalid', {
        flag: PROTOCOL_V2_ENV,
        value: raw.slice(0, 64),
      });
    } catch {
      /* logging must never fail startup or a request */
    }
  }
  return false;
}

/** Test seam: let a later invalid value log again in the same process. */
export function resetProtocolV2FlagForTests(): void {
  warnedValue = null;
}
