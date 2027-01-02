/**
 * Single protocol capability registry and protocol epoch contract.
 *
 * Every capability Hermit negotiates over HTTP (`/api/meta`) or WebSocket
 * (`hello.capabilities`, `client_state.capabilities`, URL query) is declared
 * here once: name, direction, the protocol epoch it was introduced in, and a
 * short description. The baseline arrays exported below are derived from this
 * table, so server and web never keep a second hand-maintained list.
 *
 * Epoch semantics: epoch 1 is the 0.2.4 baseline (capability names, `hello`,
 * `/api/meta`, `/api/health` and the message types shipped there). New
 * protocol additions are append-only within an older peer's contract; a
 * breaking semantic change increments the epoch. Missing `protocolEpoch`
 * means 1. Capabilities introduced in a later epoch are never advertised to,
 * or sent by, a peer that did not declare the newer table.
 *
 * Additive capabilities (`additive: true`) are optional features that may be
 * negotiated by name on any epoch, including the default protocol v1 path:
 * current servers advertise them in `hello` and `/api/meta`, and a client only
 * declares them after seeing the advertisement. They never enter the frozen
 * 0.2.4 baseline exports or the epoch lists, so a 0.2.4 peer never receives
 * a capability name it does not know.
 */

export const FRAME_CHUNKS_CAPABILITY = 'frame_chunks';
export const SESSION_TAIL_CAPABILITY = 'session_tail';
export const VIEW_SUBSCRIPTION_CAPABILITY = 'view_subscription';
export const SESSION_ORIGIN_RUN_CAPABILITY = 'session_origin_run';
export const SERVER_STOP_CAPABILITY = 'server_stop';
export const SESSION_BOUNDED_DETAIL_CAPABILITY = 'session_bounded_detail';
export const SESSION_STATE_WATCH_CAPABILITY = 'session_state_watch';

export const PROTOCOL_EPOCH_CAPABILITY = 'protocol_epoch';
export const CAPABILITY_TABLE_V2_CAPABILITY = 'capability_table_v2';
export const RUN_CURSOR_V2_CAPABILITY = 'run_cursor_v2';
export const API_ROLLOUT_CAPABILITY = 'api_rollout';
export const TERMINAL_RELAY_LEASE_CAPABILITY = 'terminal_relay_lease';
export const RUNNER_GENERATION_CAPABILITY = 'runner_generation';

export type CapabilityDirection = 'client' | 'server';

export interface CapabilityDefinition {
  name: string;
  directions: readonly CapabilityDirection[];
  /** Protocol epoch that first defined this capability (1 = 0.2.4 baseline). */
  sinceEpoch: number;
  /**
   * Optional additive capability: advertised by current servers and negotiated
   * by name after hello on every epoch, without entering the frozen epoch
   * tables or the 0.2.4 baseline exports.
   */
  additive?: boolean;
  description: string;
}

/** Epoch 1 is the 0.2.4 baseline; missing `protocolEpoch` is read as this. */
export const BASELINE_PROTOCOL_EPOCH = 1;
/** Protocol epoch implemented by this build (P0 additions: epoch, table v2, cursor v2 fields). */
export const PROTOCOL_EPOCH = 2;

/** Legacy `client_state.capabilities` cap enforced by 0.2.4 servers. */
export const CAPABILITIES_LEGACY_MAX = 16;
/** v2 logical cap on a capability list; longer lists are truncated and logged. */
export const CAPABILITIES_MAX = 32;
/** Structural bound on the raw array; longer lists or non-string entries reject the frame. */
export const CAPABILITIES_HARD_MAX = 64;

/**
 * Order here defines the stable order of normalized capability lists and of
 * the baseline exports below. Do not reorder existing entries: peers compare
 * the lists as arrays and tests assert their exact order.
 */
export const CAPABILITY_TABLE = [
  {
    name: 'resync',
    directions: ['client', 'server'],
    sinceEpoch: 1,
    description: 'Chunked run_resync replacement channel and outbound-overflow recovery.',
  },
  {
    name: FRAME_CHUNKS_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 1,
    description: 'Transport-level fragmentation of oversized server frames.',
  },
  {
    name: SESSION_TAIL_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 1,
    description: 'Bounded session tail projections negotiated per connection.',
  },
  {
    name: VIEW_SUBSCRIPTION_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 1,
    description: 'Visible-window subscription separated from read intent.',
  },
  {
    name: SESSION_ORIGIN_RUN_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 1,
    description: 'Session summaries carry the run id that created the session.',
  },
  {
    name: SERVER_STOP_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 1,
    description: 'Local-owner-only POST /api/server/stop and stop-related health fields.',
  },
  {
    name: PROTOCOL_EPOCH_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 2,
    description: 'hello, /api/meta and /api/health carry the integer protocolEpoch.',
  },
  {
    name: CAPABILITY_TABLE_V2_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 2,
    description: 'Server validates the v2 capability table and accepts a client_state resend.',
  },
  {
    name: RUN_CURSOR_V2_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 2,
    description: 'run_resync cursor and reset fields (full replay semantics land in P3).',
  },
  {
    name: API_ROLLOUT_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 3,
    description: 'API upgrade rollout state and switching contract (P3).',
  },
  {
    name: TERMINAL_RELAY_LEASE_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 3,
    description: 'Terminal relay lease accounting across API handover (P3).',
  },
  {
    name: RUNNER_GENERATION_CAPABILITY,
    directions: ['server'],
    sinceEpoch: 3,
    description: 'Runner generation ids carried by hello and run events (P3/P4).',
  },
  {
    name: SESSION_BOUNDED_DETAIL_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 1,
    additive: true,
    description: 'Explicit bounded detail contract (bounded=1): latest-first projection, truncation and skip scope.',
  },
  {
    name: SESSION_STATE_WATCH_CAPABILITY,
    directions: ['client', 'server'],
    sinceEpoch: 1,
    additive: true,
    description:
      'Independent session state plane: state watch ack, turnState/stateGap/stateStale and optional content versions.',
  },
] as const satisfies readonly CapabilityDefinition[];

type CapabilityEntry = (typeof CAPABILITY_TABLE)[number];
type NameWithDirection<E, D extends CapabilityDirection> = E extends {
  readonly directions: readonly CapabilityDirection[];
  readonly name: infer N;
}
  ? D extends E['directions'][number]
    ? N
    : never
  : never;

/** Every capability this direction may ever know, including future epochs. */
export type ClientCapability = NameWithDirection<CapabilityEntry, 'client'>;
export type ServerCapability = NameWithDirection<CapabilityEntry, 'server'>;

function isAdditive(entry: CapabilityEntry): boolean {
  return 'additive' in entry && entry.additive === true;
}

function entriesFor(direction: CapabilityDirection, maxEpoch: number): readonly CapabilityEntry[] {
  return CAPABILITY_TABLE.filter(
    (entry) =>
      (entry.directions as readonly CapabilityDirection[]).includes(direction) &&
      !isAdditive(entry) &&
      entry.sinceEpoch <= maxEpoch,
  );
}

function advertisedEntriesFor(direction: CapabilityDirection, maxEpoch: number): readonly CapabilityEntry[] {
  return CAPABILITY_TABLE.filter(
    (entry) =>
      (entry.directions as readonly CapabilityDirection[]).includes(direction) &&
      (isAdditive(entry) || entry.sinceEpoch <= maxEpoch),
  );
}

/** Client capabilities at a protocol epoch, in registry order (frozen epoch table). */
export function clientCapabilitiesAtEpoch(epoch: number): readonly ClientCapability[] {
  return entriesFor('client', epoch).map((entry) => entry.name as ClientCapability);
}

/** Server capabilities at a protocol epoch, in registry order (frozen epoch table). */
export function serverCapabilitiesAtEpoch(epoch: number): readonly ServerCapability[] {
  return entriesFor('server', epoch)
    .map((entry) => entry.name as ServerCapability)
    .slice(0, CAPABILITIES_MAX);
}

/**
 * Server capabilities advertised in `hello` and `/api/meta` at an epoch:
 * the epoch table plus additive capabilities, which are available on every
 * epoch and only sent by a client after seeing them here.
 */
export function serverAdvertisedCapabilities(epoch: number): readonly ServerCapability[] {
  return advertisedEntriesFor('server', epoch)
    .map((entry) => entry.name as ServerCapability)
    .slice(0, CAPABILITIES_MAX);
}

/**
 * Client capabilities negotiable at an epoch: the epoch table plus additive
 * capabilities, which a current client may declare once the server has
 * advertised them.
 */
export function clientNegotiableCapabilitiesAtEpoch(epoch: number): readonly ClientCapability[] {
  return advertisedEntriesFor('client', epoch)
    .map((entry) => entry.name as ClientCapability)
    .slice(0, CAPABILITIES_MAX);
}

/**
 * Baseline lists advertised by 0.2.4 and kept by this build when the protocol
 * v2 switch is off. Kept as named exports because older clients import them.
 */
export const CLIENT_CAPABILITIES: readonly ClientCapability[] = clientCapabilitiesAtEpoch(BASELINE_PROTOCOL_EPOCH);
export const SERVER_CAPABILITIES: readonly ServerCapability[] = serverCapabilitiesAtEpoch(BASELINE_PROTOCOL_EPOCH);

/** Read an optional `protocolEpoch`; missing or malformed values fall back to epoch 1. */
export function protocolEpochOf(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= BASELINE_PROTOCOL_EPOCH
    ? value
    : BASELINE_PROTOCOL_EPOCH;
}

/**
 * Capabilities a client may declare on its first frame before seeing the
 * server's hello. Always within the 0.2.4 whitelist and cap (<= 16), so an old
 * server never rejects the first `client_state`.
 */
export function initialClientCapabilities(): ClientCapability[] {
  return [...CLIENT_CAPABILITIES];
}

/**
 * Capabilities a newer client sends after reading hello (or /api/meta).
 * Without `capability_table_v2` it degrades to the baseline subset the server
 * advertised; with it, it may add capabilities introduced in newer epochs up
 * to both the server's and this client's epoch, still <= CAPABILITIES_MAX.
 */
export function clientCapabilitiesForServer(
  serverCapabilities: readonly string[] | undefined,
  protocolEpoch: unknown = BASELINE_PROTOCOL_EPOCH,
): ClientCapability[] {
  const advertised = new Set(Array.isArray(serverCapabilities) ? serverCapabilities : []);
  const serverEpoch = protocolEpochOf(protocolEpoch);
  const tableV2 = advertised.has(CAPABILITY_TABLE_V2_CAPABILITY) && serverEpoch >= 2;
  const maxEpoch = tableV2 ? Math.min(PROTOCOL_EPOCH, serverEpoch) : BASELINE_PROTOCOL_EPOCH;
  return advertisedEntriesFor('client', maxEpoch)
    .filter((entry) => advertised.has(entry.name))
    .map((entry) => entry.name as ClientCapability)
    .slice(0, CAPABILITIES_MAX);
}

export type ClientCapabilitiesIssue =
  | { kind: 'rejected'; reason: 'not_array' | 'non_string' | 'too_long'; received?: number }
  | { kind: 'truncated'; received: number; kept: number };

export type ClientCapabilitiesNormalization =
  | { ok: true; capabilities: ClientCapability[]; issue?: ClientCapabilitiesIssue }
  | { ok: false; issue: ClientCapabilitiesIssue };

/**
 * Validate and normalize `client_state.capabilities` for the v2 table:
 * - must be an array of strings; length > CAPABILITIES_HARD_MAX (64) or any
 *   non-string entry rejects the whole frame (the connection keeps its
 *   baseline);
 * - unknown names are ignored without error;
 * - known capabilities are de-duplicated in registry order, capped at
 *   CAPABILITIES_MAX (32); lists longer than 32 are truncated and report a
 *   `truncated` issue so the server can log it.
 */
export function normalizeClientCapabilitiesV2(
  value: unknown,
  maxEpoch: number = PROTOCOL_EPOCH,
): ClientCapabilitiesNormalization {
  if (!Array.isArray(value)) {
    return { ok: false, issue: { kind: 'rejected', reason: 'not_array' } };
  }
  if (value.length > CAPABILITIES_HARD_MAX) {
    return { ok: false, issue: { kind: 'rejected', reason: 'too_long', received: value.length } };
  }
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return { ok: false, issue: { kind: 'rejected', reason: 'non_string', received: value.length } };
    }
  }
  const requested = new Set<string>(value);
  const known = advertisedEntriesFor('client', maxEpoch)
    .filter((entry) => requested.has(entry.name))
    .map((entry) => entry.name as ClientCapability);
  const kept = known.slice(0, CAPABILITIES_MAX);
  if (value.length > CAPABILITIES_MAX || known.length > CAPABILITIES_MAX) {
    return { ok: true, capabilities: kept, issue: { kind: 'truncated', received: value.length, kept: kept.length } };
  }
  return { ok: true, capabilities: kept };
}
