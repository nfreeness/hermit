/**
 * Server capability contract read from `GET /api/meta`.
 *
 * `SERVER_CAPABILITIES` is the single list shared with the server and the
 * WebSocket `hello` handshake. New UI that depends on a server feature checks
 * `serverSupports(name)` instead of comparing version strings; an old server
 * omits the field, which means the empty baseline list. Unknown names are
 * ignored so a newer server stays usable with this client.
 *
 * WebSocket connection capabilities remain authoritative for connection-level
 * negotiation (`hello.capabilities` and `client_state.capabilities`); this
 * module only answers what the connected server advertises on `/api/meta`.
 */
import { t } from '@lingui/core/macro';
import {
  SERVER_CAPABILITIES,
  type ServerCapability,
  type ClientLogDataValue,
  type ClientLogMsg,
  type ServerLogLevel,
} from '@hermit/protocol';
import { ApiError, UnauthorizedError, api, getToken, onTokenChange } from './api';
import { logClientEvent } from './diagnostics/clientLog';

type LogFn = (level: ServerLogLevel, msg: ClientLogMsg, data?: Record<string, ClientLogDataValue>) => void;

export interface MetaCapabilitiesResult {
  capabilities: ServerCapability[];
  /** Set when the response shape was unusable and capabilities fell back to baseline []. */
  invalidReason: 'invalid_meta' | 'invalid_capabilities' | null;
}

const KNOWN = new Set<string>(SERVER_CAPABILITIES);

/** Pure parser for `/api/meta`; missing `capabilities` is the old-server baseline []. */
export function readMetaCapabilities(meta: unknown): MetaCapabilitiesResult {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return { capabilities: [], invalidReason: 'invalid_meta' };
  }
  const record = meta as { capabilities?: unknown };
  if (record.capabilities === undefined) return { capabilities: [], invalidReason: null };
  if (!Array.isArray(record.capabilities)) {
    return { capabilities: [], invalidReason: 'invalid_capabilities' };
  }
  const capabilities: ServerCapability[] = [];
  for (const value of record.capabilities) {
    if (typeof value !== 'string') {
      return { capabilities: [], invalidReason: 'invalid_capabilities' };
    }
    if (KNOWN.has(value) && !capabilities.includes(value as ServerCapability)) {
      capabilities.push(value as ServerCapability);
    }
  }
  return { capabilities, invalidReason: null };
}

// Capabilities are populated after `/api/meta` answers; until then the safe
// default is the baseline (none of the optional capabilities are known true).
let capabilities = new Set<string>();
let generation = 0;
let pendingLoad: Promise<void> | null = null;
let installed = false;

export function serverSupports(capability: ServerCapability | string): boolean {
  return capabilities.has(capability);
}

export function resetServerCapabilitiesForTests(): void {
  capabilities = new Set<string>();
  generation += 1;
  pendingLoad = null;
  installed = false;
}

/** Apply a `/api/meta` payload, logging a malformed capabilities contract once. */
export function applyServerMetaCapabilities(meta: unknown, report: LogFn = logClientEvent): ServerCapability[] {
  const result = readMetaCapabilities(meta);
  if (result.invalidReason) {
    report('warn', 'server_meta_invalid', { reason: result.invalidReason });
  }
  capabilities = new Set(result.capabilities);
  return result.capabilities;
}

function metaFailureReason(error: unknown): string | null {
  if (error instanceof UnauthorizedError) return null;
  if (error instanceof ApiError) return `http_${error.status}`;
  if (error instanceof SyntaxError) return 'invalid_response';
  return 'unavailable';
}

/**
 * Load `/api/meta` once per token; older servers simply omit the field.
 * A forced refresh (token change or WS hello/reconnect) only replaces the
 * current set once the request succeeds: a failed refresh keeps the previous
 * capabilities instead of collapsing to the baseline and logs the reason.
 */
export function loadServerCapabilities(options: { force?: boolean; log?: LogFn } = {}): Promise<void> {
  if (pendingLoad && !options.force) return pendingLoad;
  if (options.force) generation += 1;
  const requestGeneration = generation;
  const report = options.log ?? logClientEvent;
  const load = api
    .meta()
    .then((meta) => {
      if (requestGeneration !== generation) return;
      applyServerMetaCapabilities(meta, report);
    })
    .catch((error: unknown) => {
      if (requestGeneration !== generation) return;
      const reason = metaFailureReason(error);
      if (reason) report('warn', 'server_meta_invalid', { reason });
    });
  pendingLoad = load;
  return load;
}

/**
 * Refresh capabilities whenever the active token changes. Installing twice in
 * one page is harmless (HMR/tests guard via reset).
 */
export function installServerCapabilities(): void {
  if (installed) return;
  installed = true;
  onTokenChange(() => {
    void loadServerCapabilities({ force: true });
  });
  if (getToken()) void loadServerCapabilities();
}

/**
 * Message for a feature that needs a capability the server does not advertise.
 * Currently no baseline flow is gated; future features render this with their
 * existing toast/disabled state.
 */
export function serverCapabilityNotice(capability: ServerCapability, report: LogFn = logClientEvent): string | null {
  if (serverSupports(capability)) return null;
  report('warn', 'server_capability_missing', { capability });
  return t`当前服务端版本过旧，请更新 Hermit 服务端`;
}
