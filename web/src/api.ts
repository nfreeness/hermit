import type {
  AgentBackend,
  AgentBackendInfo,
  AttachmentUpload,
  Capabilities,
  ClaudeSettingsScope,
  ClaudeSettingsSnapshot,
  CostPeriodKind,
  CostSessionSort,
  CostSortOrder,
  CostStatus,
  CostSummary,
  DiagnosticsStatus,
  ExtensionConfigSnapshot,
  ExtensionConfigWriteRequest,
  ExtensionConfigWriteResult,
  ExtensionModuleView,
  ExtensionMutationResult,
  ExtensionReloadRequest,
  ExtensionsSnapshot,
  ExtensionToggleRequest,
  ExtensionUninstallRequest,
  FileContent,
  FileListing,
  FileSearchResult,
  FsListing,
  GitDiff,
  GitStatus,
  GoalState,
  ImageRef,
  McpServerConfig,
  McpServerRemoveRequest,
  McpServerWriteRequest,
  PlanUsageSnapshot,
  Preferences,
  PluginDetailView,
  ProjectInfo,
  SessionChanges,
  ExportPrepareResponse,
  ExportFormat,
  SessionControl,
  SessionDetail,
  SessionDetailDelta,
  SessionOutlinePage,
  ContentOrder,
  StateOrder,
  Order,
  BoundedDetail,
  SessionStateSnapshot,
  BackgroundTaskInfo,
  Branch,
  TurnInfo,
  SessionSearchResponse,
  SessionSummary,
  SetLogLevelRequest,
  ShortcutPatch,
  SidebarCommand,
  SkillContent,
  SubagentDetail,
  SubagentInfo,
  SystemPromptDetail,
  SystemPromptInfo,
  SystemPromptsResponse,
  TaskOutput,
  TurnFileDiff,
  ServerLogLevel,
  ServerLogsResponse,
  ServerCapability,
  ServerLogSource,
  WsClientDescriptor,
} from '@hermit/protocol';
import { clearTokenFromNative, getMobileBridge, saveTokenToNative } from './mobile';
import { t } from '@lingui/core/macro';
import { errorText } from './i18n/server-errors';
import { serverAssetUrl, serverOrigin, serverUrl } from './serverBase';

const TOKEN_KEY = 'hermit.token';
const CLIENT_KEY = 'hermit.client-id';

/**
 * Identifies this tab to the server so a settings write it made is not handed
 * back to it as a change from elsewhere. Kept in `sessionStorage`: a reload
 * keeps the same identity, a second tab gets its own.
 */
export const clientId: string = (() => {
  try {
    const existing = sessionStorage.getItem(CLIENT_KEY);
    if (existing) return existing;
    const bytes = crypto.getRandomValues(new Uint8Array(9));
    const created = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem(CLIENT_KEY, created);
    return created;
  } catch {
    // Blocked storage: the id only saves a redundant refetch, so an ephemeral
    // value is enough.
    return Math.random().toString(36).slice(2, 14);
  }
})();

/** The native shell's token bridge; absent in a plain browser. */
interface DesktopTokenBridge {
  getToken?: () => string;
  /** Read the shell's key file again; used after a rotation closed the socket. */
  refreshToken?: () => string;
  onTokenChange?: (listener: (token: string) => void) => () => void;
}

function desktopTokenBridge(): DesktopTokenBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { hermitDesktop?: DesktopTokenBridge }).hermitDesktop;
  return bridge && typeof bridge.getToken === 'function' ? bridge : null;
}

/**
 * A desktop page clears the key for this window only; the file the shell owns
 * is still the source. `null` means "ask the shell", `''` means "this window
 * has no key".
 */
let desktopTokenOverride: string | null = null;

export function getToken(): string {
  const desktop = desktopTokenBridge();
  if (desktop) {
    if (desktopTokenOverride !== null) return desktopTokenOverride;
    try {
      return desktop.getToken?.() ?? '';
    } catch {
      return '';
    }
  }
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    // Storage can be blocked outright (Safari's block-all-cookies, a sandboxed
    // frame). That is "no token", not a crash on the pairing page.
    return '';
  }
}

/**
 * Everything derived from this browser's key — the cache scope, the sockets —
 * has to drop what it held for the old one. Registered by the modules that own
 * that state so a key change anywhere is handled once.
 */
const tokenListeners = new Set<() => void>();

function notifyTokenChange(): void {
  for (const listener of tokenListeners) {
    try {
      listener();
    } catch {
      // A listener must never break pairing, which is the only way back in.
    }
  }
}

/**
 * Ask the desktop shell to read its key file again. A rotation writes a new
 * key and closes the socket with 4001; without this the window would sit on
 * the token gate even though the shell already knows the replacement.
 */
export function refreshDesktopToken(): string | null {
  const bridge = (window as unknown as { hermitDesktop?: DesktopTokenBridge }).hermitDesktop;
  if (!bridge || typeof bridge.refreshToken !== 'function') return null;
  const previous = getToken();
  try {
    const token = bridge.refreshToken() || '';
    desktopTokenOverride = null;
    if (token !== previous) notifyTokenChange();
    return token || null;
  } catch {
    return null;
  }
}

export function onTokenChange(listener: () => void): void {
  tokenListeners.add(listener);
}

/**
 * Store or clear this browser's key. Returns false when storage refused the
 * write (quota, storage blocked outright): a caller that just received a
 * one-time key must know, because that response is the only copy of it.
 */
export function setToken(token: string): boolean {
  const previous = getToken();
  const desktop = desktopTokenBridge();
  if (desktop) {
    // The shell owns the canonical key; this window only overrides it. A
    // reload asks the shell again, which is also how a rotation reaches us.
    desktopTokenOverride = token;
  } else {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {
      return false;
    }
  }
  if (previous !== token) {
    // In a native shell the server profile owns the canonical copy; keep it in
    // step with pairing, pasted-token and revocation paths. Tokens are keyed
    // by the server origin, not the page's document origin.
    const origin = serverOrigin();
    if (origin) {
      if (token) saveTokenToNative(origin, token);
      else clearTokenFromNative(origin);
    }
    notifyTokenChange();
  }
  return true;
}

export class UnauthorizedError extends Error {}

/** A session detail request that outlived its deadline. */
export class RequestTimeoutError extends Error {
  readonly code = 'timeout';
  constructor() {
    super('request timeout');
    this.name = 'RequestTimeoutError';
  }
}

/**
 * Deadline for the requests that open or refresh a conversation. A server that
 * stalls mid-request must not leave the pane loading forever; callers turn this
 * into a retry or an explicit failure instead. Exported for tests and recovery
 * timing.
 */
export const DETAIL_REQUEST_TIMEOUT_MS = 10_000;

async function withRequestDeadline<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (timedOut) throw new RequestTimeoutError();
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onAbort);
  }
}

export type RelocateSessionResult =
  | { ok: true; status: 'relocated'; sessionId: string; projectPath: string; projectId: string }
  | { ok: false; status: 'needs_trust'; directory: string; trustRoot?: string };

/** 200 body for `bounded=1` when the client is current or hidden (no items). */
export interface BoundedUnchangedDetail {
  sessionId: string;
  epoch: string;
  stateOrder: Order;
  contentOrder?: ContentOrder;
  metaVersion?: string;
  unchanged: true;
  bounded: BoundedDetail;
}

export class ApiError extends Error {
  status: number;
  /** The server's structured body, which carries versions on a 409. */
  body?: Record<string, unknown>;
  /** Minimum retry delay from a numeric `Retry-After` header, when present. */
  retryAfterMs?: number;
  constructor(message: string, status: number, body?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

const configRecoveryListeners = new Set<(error: ApiError) => void>();

/** Notified when a write is refused because config recovery is pending. */
export function onConfigRecoveryRequired(listener: (error: ApiError) => void): () => void {
  configRecoveryListeners.add(listener);
  return () => {
    configRecoveryListeners.delete(listener);
  };
}

async function parseError(response: Response): Promise<never> {
  let message = t`请求失败 (${response.status})`;
  let body: Record<string, unknown> | undefined;
  try {
    body = (await response.json()) as Record<string, unknown>;
    if (typeof body?.error === 'string') {
      message = errorText(body.code, body.error, typeof body.detail === 'string' ? body.detail : undefined);
    }
  } catch {
    /* ignore */
  }
  if (response.status === 401) throw new UnauthorizedError('unauthorized');
  const error = new ApiError(message, response.status, body);
  const retryAfter = response.headers.get('retry-after');
  const retryAfterSeconds = retryAfter === null ? Number.NaN : Number(retryAfter);
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    error.retryAfterMs = Math.min(retryAfterSeconds, 30) * 1000;
  }
  if (response.status === 409 && body?.code === 'config_recovery_pending') {
    for (const listener of configRecoveryListeners) {
      try {
        listener(error);
      } catch {
        // A listener must not mask the request error the caller is about to see.
      }
    }
  }
  throw error;
}

/**
 * A GET that may be answered with `304 Not Modified`. `data` is null exactly
 * then: the caller already holds the body that produced `etag`.
 */
interface CachedResult<T> {
  data: T | null;
  etag: string | null;
  /** Read-model progress at the moment this body was produced. */
  index: IndexHeader | null;
  /** Sessions revision this body was produced against, when the server sent it. */
  revision: number | null;
}

/**
 * The `X-Hermit-Index` header: a list response built while `building` is set
 * is partial, and the client merges it with what it already has instead of
 * replacing (or caching) it.
 */
interface IndexHeader {
  epoch: number;
  building: boolean;
  phase: 'summary' | 'text' | 'idle';
  ready: boolean;
}

function parseIndexHeader(value: string | null): IndexHeader | null {
  if (!value) return null;
  const epoch = /(?:^|;)epoch=(\d+)/.exec(value)?.[1];
  const building = /(?:^|;)building=([01])/.exec(value)?.[1];
  const phase = /(?:^|;)phase=(summary|text|idle)/.exec(value)?.[1];
  const ready = /(?:^|;)ready=([01])/.exec(value)?.[1];
  if (!epoch || building === undefined || !phase || ready === undefined) return null;
  return {
    epoch: Number(epoch),
    building: building === '1',
    phase: phase as IndexHeader['phase'],
    ready: ready === '1',
  };
}

async function requestCached<T>(
  path: string,
  etag: string | null,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<CachedResult<T>> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (etag) headers.set('If-None-Match', etag);
  const execute = async (requestSignal: AbortSignal | undefined): Promise<CachedResult<T>> => {
    const response = await fetch(serverUrl(path), { headers, signal: requestSignal });
    const index = parseIndexHeader(response.headers.get('x-hermit-index'));
    const revision = parseRevisionHeader(response.headers.get('x-hermit-sessions-revision'));
    if (response.status === 304) return { data: null, etag, index, revision };
    if (!response.ok) await parseError(response);
    return {
      data: (await response.json()) as T,
      etag: response.headers.get('etag'),
      index,
      revision,
    };
  };
  return timeoutMs === undefined ? execute(signal) : withRequestDeadline(timeoutMs, signal, execute);
}

function parseRevisionHeader(value: string | null): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function requestWithIndexInit<T>(
  path: string,
  init?: RequestInit,
): Promise<{ data: T; index: IndexHeader | null }> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  headers.set('X-Hermit-Client', clientId);
  const response = await fetch(serverUrl(path), { ...init, headers });
  if (!response.ok) await parseError(response);
  return {
    data: (await response.json()) as T,
    index: parseIndexHeader(response.headers.get('x-hermit-index')),
  };
}

async function requestWithIndex<T>(
  path: string,
  signal?: AbortSignal,
): Promise<{ data: T; index: IndexHeader | null }> {
  return requestWithIndexInit<T>(path, { signal });
}

async function request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const execute = async (signal: AbortSignal | undefined): Promise<T> => {
    const token = getToken();
    const headers = new Headers(init?.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    headers.set('X-Hermit-Client', clientId);

    const response = await fetch(serverUrl(path), { ...init, headers, signal });
    if (!response.ok) await parseError(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  };
  return timeoutMs === undefined
    ? execute(init?.signal ?? undefined)
    : withRequestDeadline(timeoutMs, init?.signal ?? undefined, execute);
}

/** What every settings write returns: the file as written, and its new version. */
interface ClaudeSettingsWriteResult {
  ok: true;
  path: string;
  settings: Record<string, unknown>;
  /** Fingerprint of the bytes now on disk, usable as the next `ifVersion`. */
  version?: string | null;
  /** The CLI could not verify the write; the client words the warning. */
  unverified?: boolean;
}

export interface MetaInfo {
  tokenRequired: boolean;
  home: string;
  projectsDir: string;
  version: number | string;
  port: number;
  agentSdkVersion?: string;
  /** Optional capability list; older servers omit it (baseline []). */
  capabilities?: ServerCapability[];
}

/** Mirrors `server/src/http/remote.ts`; the server probes, the UI only shows. */
export interface RemoteStatus {
  owner: string;
  port: number;
  /** The server only listens on loopback; no other device can reach it. */
  loopbackOnly: boolean;
  tailscale: {
    installed: boolean;
    online: boolean;
    ip4?: string;
    ip6?: string;
    dnsName?: string;
  };
  https: {
    available: boolean;
    origin?: string;
    /** A serve rule that still names the host this node had before a rename. */
    staleHost?: string;
  };
  http: {
    available: boolean;
    origin?: string;
    /** Why there is no direct address, when there is none. */
    reason?: 'loopback' | 'bound' | 'not-allowed';
  };
  /**
   * A public entry (Funnel or `HERMIT_PUBLIC_ORIGINS`). `enabled` is
   * fail-closed: it can be true while `probeOk` is false, which means the CLI
   * could not prove Funnel is off.
   */
  funnel: { enabled: boolean; origin?: string; probeOk: boolean };
  /** Whether a six-digit code alone is accepted right now. */
  pairing: { secretRequired: boolean };
}

/** A paired key, as the settings page shows it. Mirrors `state/devices.ts`. */
export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string | null;
  online: boolean;
  /** Connected *and* in the foreground; a locked phone is online but not this. */
  visible: boolean;
  /** Source address the server saw; null on records from before it kept one. */
  address: string | null;
  /** Paired from this machine. */
  local: boolean;
  /** What the user agent claimed; null when the device sent none. */
  platform: string | null;
  browser: string | null;
  /** Tailscale peer name and OS, when the source address belongs to one. */
  host: string | null;
  os: string | null;
  /** Live sockets authorized by this key. */
  connections: number;
}

interface DevicesResponse {
  devices: DeviceInfo[];
}

export interface PairingCode {
  code: string;
  /**
   * Required while the public entry is on. The QR code carries it; six digits
   * alone are refused when anyone on the internet can reach this server.
   */
  secret: string;
  /** Whether the panel must say "scan the QR code" instead of "type the code". */
  secretRequired: boolean;
  formatted: string;
  /** Server clock; a device created at or after this came from this code. */
  createdAt: string;
  expiresAt: string;
}

export const api = {
  meta: () => request<MetaInfo>('/api/meta'),
  /** Local only. Each paired device has its own key. */
  devices: () => request<DevicesResponse>('/api/devices'),
  /** Any key may read its own row — a phone's settings page names itself. */
  deviceSelf: () => request<{ device: DeviceInfo | null }>('/api/devices/self'),
  /** Local only. Five minutes, one code at a time, one use. */
  createPairingCode: () => request<PairingCode>('/api/devices/pair-code', { method: 'POST' }),
  /** Cancelling the panel spends the code now instead of leaving it live. */
  clearPairingCode: () => request<{ ok: true }>('/api/devices/pair-code', { method: 'DELETE' }),
  renameDevice: (id: string, label: string) =>
    request<{ device: DeviceInfo }>(`/api/devices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ label }),
    }),
  revokeDevice: (id: string) =>
    request<{ ok: true; closed: number; runs: number; terminals: number }>(`/api/devices/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  /** The one call that works without a key: exchanges a code for this device's token. */
  pair: (code: string, secret?: string | null) =>
    request<{ token: string; device: { id: string; label: string } }>('/api/pair', {
      method: 'POST',
      body: JSON.stringify(secret ? { code, secret } : { code }),
      // A captive portal or a black-holed tunnel can hold the request open
      // forever; the page needs an error state to offer a retry.
      signal: AbortSignal.timeout(15_000),
    }),
  /**
   * `force` skips the server's one-minute probe cache. The retry control must
   * use it: after installing Tailscale the cached answer would otherwise keep
   * saying "not reachable" for up to a minute.
   */
  remote: (force = false) => request<RemoteStatus>(force ? '/api/remote?refresh=1' : '/api/remote'),
  /** Projects plus the index header; list refreshes need to know if partial. */
  projectsWithIndex: (signal?: AbortSignal) => requestWithIndex<ProjectInfo[]>('/api/projects', signal),
  /** Small enough to always transfer, but usually unchanged: `etag` yields a 304. */
  sessions: (etag: string | null = null, projectId?: string, signal?: AbortSignal) =>
    requestCached<SessionSummary[]>(
      projectId ? `/api/sessions?projectId=${encodeURIComponent(projectId)}&compact=1` : '/api/sessions?compact=1',
      etag,
      signal,
    ),
  /** Sidebar summaries for just the ids a broadcast named, with the revision. */
  sessionChanges: (ids: string[], signal?: AbortSignal) =>
    requestWithIndexInit<SessionChanges>('/api/sessions/changes', {
      method: 'POST',
      body: JSON.stringify({ ids }),
      signal,
    }),
  session: (id: string, etag: string | null = null, signal?: AbortSignal, timeoutMs = DETAIL_REQUEST_TIMEOUT_MS) =>
    requestCached<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`, etag, signal, timeoutMs),
  /**
   * Bounded tail-first detail (`bounded=1`, gated by the negotiated
   * `session_bounded_detail` capability). Always answers a deterministic
   * shape: a bounded detail/window, or an unchanged `current`/`hidden`
   * marker; 503/422 carry `bounded` inside the ApiError body.
   */
  sessionBounded: (
    id: string,
    options: {
      limit?: number;
      maxBytes?: number;
      acceptMetadataPartial?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ) => {
    const params = new URLSearchParams({
      tail: '1',
      acceptMetadataPartial: options.acceptMetadataPartial === false ? '0' : '1',
      limit: String(options.limit ?? 160),
      bounded: '1',
    });
    if (options.maxBytes) params.set('maxBytes', String(options.maxBytes));
    return request<SessionDetail | BoundedUnchangedDetail>(
      `/api/sessions/${encodeURIComponent(id)}?${params.toString()}`,
      { signal: options.signal },
      options.timeoutMs ?? DETAIL_REQUEST_TIMEOUT_MS,
    );
  },
  /** Independent state snapshot; `since` at/after current answers unchanged. */
  sessionState: (id: string, since?: Order | null, signal?: AbortSignal) => {
    const query = since ? `?since=${encodeURIComponent(JSON.stringify(since))}` : '';
    return request<SessionStateSnapshot>(
      `/api/sessions/${encodeURIComponent(id)}/state${query}`,
      { signal },
      DETAIL_REQUEST_TIMEOUT_MS,
    );
  },
  /** Bounded slice of one item's serialized JSON for "load full content". */
  sessionItemSlice: (
    id: string,
    itemId: string,
    offset = 0,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
  ) => {
    const params = new URLSearchParams({ slice: String(offset) });
    if (options.maxBytes) params.set('maxBytes', String(options.maxBytes));
    return request<{
      itemId: string;
      offset: number;
      nextOffset: number;
      totalChars: number;
      done: boolean;
      chunk: string;
    }>(`/api/sessions/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}?${params.toString()}`, {
      signal: options.signal,
    });
  },
  /**
   * The runtime's own goal, read back when a conversation opens. A goal
   * outlives its run but not the window that saw its events; the transcript
   * only records the snapshots the runtime wrote into the conversation.
   */
  sessionGoal: (id: string, signal?: AbortSignal) =>
    request<{ goal: GoalState | null; native: boolean }>(`/api/sessions/${encodeURIComponent(id)}/goal`, { signal }),
  /**
   * Server-side export prepare: reports whether the persisted transcript is
   * missing live items from the active run and returns the stream URL.
   */
  prepareSessionExport: (
    id: string,
    query: {
      format: ExportFormat;
      locale?: string;
      themeFamily?: string;
      theme?: string;
      uiFontSize?: number;
      codeFontSize?: number;
    },
  ) => {
    const params = new URLSearchParams({ format: query.format });
    if (query.locale) params.set('locale', query.locale);
    if (query.themeFamily) params.set('themeFamily', query.themeFamily);
    if (query.theme) params.set('theme', query.theme);
    if (query.uiFontSize !== undefined) params.set('uiFontSize', String(query.uiFontSize));
    if (query.codeFontSize !== undefined) params.set('codeFontSize', String(query.codeFontSize));
    return request<ExportPrepareResponse>(
      `/api/sessions/${encodeURIComponent(id)}/export/prepare?${params.toString()}`,
    ).then((prepared) => ({ ...prepared, streamUrl: serverAssetUrl(prepared.streamUrl) }));
  },
  /**
   * A window of the transcript: the tail when `before` is null, otherwise the
   * page in front of that cursor. Opening a conversation asks for this, not
   * the whole file.
   */
  sessionPage: (
    id: string,
    options: {
      before?: string | null;
      /** Search target: return the page containing this item instead of the tail. */
      around?: string | null;
      limit?: number;
      maxBytes?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ) => {
    const params = new URLSearchParams({ limit: String(options.limit ?? 160) });
    if (options.before) params.set('before', options.before);
    if (options.around) params.set('around', options.around);
    // A byte budget is opt-in: the server ignores it when absent, and a phone
    // on a slow link asks for less than a full screenful of rows.
    if (options.maxBytes) params.set('maxBytes', String(options.maxBytes));
    return request<SessionDetail>(
      `/api/sessions/${encodeURIComponent(id)}?${params.toString()}`,
      { signal: options.signal },
      options.timeoutMs ?? DETAIL_REQUEST_TIMEOUT_MS,
    );
  },
  /**
   * Read-only whole-session user-message outline page. `etag` may come from a
   * cached outline to ask for `304 Not Modified` (`data` is then null).
   */
  sessionOutline: async (
    id: string,
    options: {
      cursor?: string | null;
      limit?: number;
      etag?: string | null;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<{ data: SessionOutlinePage | null; etag: string | null }> => {
    const params = new URLSearchParams();
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    const query = params.toString();
    const result = await requestCached<SessionOutlinePage>(
      `/api/sessions/${encodeURIComponent(id)}/outline${query ? `?${query}` : ''}`,
      options.etag ?? null,
      options.signal,
      options.timeoutMs ?? DETAIL_REQUEST_TIMEOUT_MS,
    );
    return { data: result.data, etag: result.etag };
  },
  /**
   * Standard newest-page tail (`tail=1`, 80 rows / 128 KiB). New clients opt
   * into partial metadata explicitly; older servers ignore the unknown params
   * and return a normal page.
   */
  sessionTail: (
    id: string,
    options: {
      acceptMetadataPartial?: boolean;
      limit?: number;
      maxBytes?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ) => {
    const params = new URLSearchParams({ tail: '1' });
    if (options.acceptMetadataPartial !== false) params.set('acceptMetadataPartial', '1');
    if (options.limit != null) params.set('limit', String(options.limit));
    if (options.maxBytes != null) params.set('maxBytes', String(options.maxBytes));
    return request<SessionDetail>(
      `/api/sessions/${encodeURIComponent(id)}?${params.toString()}`,
      { signal: options.signal },
      options.timeoutMs ?? DETAIL_REQUEST_TIMEOUT_MS,
    );
  },
  /** Complete metadata backfill for a partial tail version. */
  sessionMetadataComplete: (id: string, version: string, signal?: AbortSignal, timeoutMs = DETAIL_REQUEST_TIMEOUT_MS) =>
    request<{
      sessionId: string;
      metaVersion: string;
      contentOrder?: ContentOrder;
      stateOrder?: StateOrder;
      metadataComplete: true;
      summary?: SessionSummary;
      turns?: TurnInfo[];
      branches?: Branch[];
      tasks?: BackgroundTaskInfo[];
      tasksStale?: boolean;
      tasksComplete?: boolean;
      metadataUncached?: boolean;
    }>(
      `/api/sessions/${encodeURIComponent(id)}?metadata=complete&version=${encodeURIComponent(version)}`,
      { signal },
      timeoutMs,
    ),
  /** Only the rows written after `after`; see SessionDetailDelta. */
  sessionDelta: (id: string, after: string, signal?: AbortSignal, timeoutMs = DETAIL_REQUEST_TIMEOUT_MS) =>
    request<SessionDetailDelta>(
      `/api/sessions/${encodeURIComponent(id)}?after=${encodeURIComponent(after)}`,
      { signal },
      timeoutMs,
    ),
  /** Titles and message text across every configured project. */
  searchSessions: (
    query: string,
    options: {
      limit?: number;
      offset?: number;
      signal?: AbortSignal;
      /** `false` on a retry: read the index without starting a refresh. */
      refresh?: boolean;
    } = {},
  ) => {
    const params = new URLSearchParams({ q: query });
    if (options.limit != null) params.set('limit', String(options.limit));
    if (options.offset) params.set('offset', String(options.offset));
    if (options.refresh === false) params.set('refresh', '0');
    return request<SessionSearchResponse>(`/api/search/sessions?${params.toString()}`, {
      signal: options.signal,
    });
  },
  forkSession: (
    id: string,
    options: {
      upToMessageId?: string;
      title?: string;
      /** Under another writer's control only the server's checked safe fork is allowed. */
      mode?: 'safe';
      expected?: { controlRevision: string; forkToken: string };
    } = {},
  ) =>
    request<{
      ok: true;
      sessionId: string;
      projectPath: string;
      /** The fork exists but its prompt binding could not be written. */
      systemPromptWarning?: 'binding_write_failed';
    }>(`/api/sessions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),
  /** Stop or release a runtime background job through the server's validated action. */
  controlSession: (id: string, action: 'stop' | 'release', expectedRevision: string) =>
    request<{ ok: true; sessionId: string; control: SessionControl | null }>(
      `/api/sessions/${encodeURIComponent(id)}/control`,
      {
        method: 'POST',
        body: JSON.stringify({ action, expectedRevision }),
      },
    ),
  /**
   * Turn an approved plan into the prompt for the next turn. Runtimes that
   * hand plan approval to the client (declared `planHandoff`) answer with the
   * prompt; the client then leaves plan mode and sends it as an ordinary run.
   */
  preparePlanApproval: (id: string, markdown: string) =>
    request<{ ok: true; prompt: string }>(`/api/sessions/${encodeURIComponent(id)}/plan-approval`, {
      method: 'POST',
      body: JSON.stringify({ markdown }),
    }),
  /** Desktop shell only: select the session's transcript file in the file manager. */
  revealSessionFile: (id: string) =>
    request<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/reveal`, { method: 'POST' }),
  subagents: (id: string, signal?: AbortSignal) =>
    request<SubagentInfo[]>(`/api/sessions/${encodeURIComponent(id)}/subagents`, { signal }),
  turnDiff: (id: string, turnId: string, filePath: string, agentId?: string) =>
    request<TurnFileDiff>(
      `/api/sessions/${encodeURIComponent(id)}/turn-diff?turnId=${encodeURIComponent(turnId)}&path=${encodeURIComponent(filePath)}${
        agentId ? `&agentId=${encodeURIComponent(agentId)}` : ''
      }`,
    ),
  subagent: (id: string, agentId: string, signal?: AbortSignal) =>
    request<SubagentDetail>(`/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(agentId)}`, {
      signal,
    }),
  taskOutput: (id: string, taskId: string) =>
    request<TaskOutput>(`/api/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/output`),
  /** The raw JSON behind one bookkeeping row, read when it is disclosed. */
  internalRaw: (id: string, line: number) =>
    request<{ raw: string }>(`/api/sessions/${encodeURIComponent(id)}/internal/${line}`),
  renameSession: (id: string, title: string) =>
    request<{ ok: true; sessionId: string; title: string }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  relocateSession: (id: string, projectPath: string, trust?: { trustAccepted: true; trustedDirectory: string }) =>
    request<RelocateSessionResult>(`/api/sessions/${encodeURIComponent(id)}/relocate`, {
      method: 'POST',
      body: JSON.stringify({
        projectPath,
        ...(trust ? { trustAccepted: trust.trustAccepted, trustedDirectory: trust.trustedDirectory } : {}),
      }),
    }),
  deleteSession: (id: string, force = false) =>
    request<{ ok: true; sessionId: string; preferences: Preferences }>(
      `/api/sessions/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    ),
  clearSessionPromptBinding: (id: string) =>
    request<{ ok: true; sessionId: string }>(`/api/sessions/${encodeURIComponent(id)}/system-prompt-binding`, {
      method: 'DELETE',
    }),
  pinSession: (id: string, pinned: boolean) =>
    request<{ ok: true; session: SessionSummary; preferences: Preferences }>(
      `/api/sessions/${encodeURIComponent(id)}/pin`,
      {
        method: 'POST',
        body: JSON.stringify({ pinned }),
      },
    ),
  archiveSession: (id: string, archived: boolean) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ archived }),
    }),
  /**
   * `at` is the mark being acknowledged. The server only clears when it still
   * matches, so a turn that lands mid-request is not swallowed. Omit it for a
   * manual "mark read", which clears whatever is there.
   */
  setSessionUnread: (id: string, unread: boolean, at?: string) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/unread`, {
      method: 'POST',
      body: JSON.stringify({ unread, ...(at ? { at } : {}) }),
    }),
  /**
   * Acknowledge the external waiting episode the user has seen. The server
   * only stores it when it still matches the prompt pending now, and answers
   * with the current summary either way — a newer prompt stays unacknowledged.
   */
  ackSessionWaiting: (id: string, episode: string) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/waiting-ack`, {
      method: 'POST',
      body: JSON.stringify({ episode }),
    }),
  setSessionModel: (id: string, model: string | null) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/model`, {
      method: 'POST',
      body: JSON.stringify({ model }),
    }),
  setSessionEffort: (id: string, effort: string | null) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/effort`, {
      method: 'POST',
      body: JSON.stringify({ effort }),
    }),
  setSessionFastMode: (id: string, fastMode: boolean | null) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/fast-mode`, {
      method: 'POST',
      body: JSON.stringify({ fastMode }),
    }),
  setSessionUltracode: (id: string, ultracode: boolean | null) =>
    request<{ ok: true; session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}/ultracode`, {
      method: 'POST',
      body: JSON.stringify({ ultracode }),
    }),
  addProject: (projectPath: string) =>
    request<{ id: string; path: string; name: string }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ path: projectPath }),
    }),
  removeProject: (id: string) =>
    request<{ ok: true; unmerged: number }>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mergeProject: (from: string, to: string) =>
    request<Preferences>('/api/projects/merge', {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    }),
  unmergeProject: (from: string) =>
    request<Preferences>('/api/projects/unmerge', {
      method: 'POST',
      body: JSON.stringify({ from }),
    }),
  renameProject: (id: string, name: string) =>
    request<{ id: string; path: string; name: string }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),
  openProjectInFileManager: (id: string) =>
    request<{ ok: true }>(`/api/projects/${encodeURIComponent(id)}/open`, { method: 'POST' }),
  fs: (dir: string) => request<FsListing>(`/api/fs?path=${encodeURIComponent(dir)}`),
  preferences: () => request<Preferences>('/api/preferences'),
  recoverConfig: (action: 'restore' | 'adopt' | 'reset', externalHash: string) =>
    request<Preferences>('/api/config/recovery', {
      method: 'POST',
      body: JSON.stringify({ action, externalHash }),
    }),
  /** The runtimes this server can drive and whether this machine has each CLI. */
  backends: () => request<{ backends: AgentBackendInfo[] }>('/api/backends'),
  savePreferences: (
    patch: Preferences & {
      shortcutsPatch?: ShortcutPatch;
      defaultSystemPromptIdsPatch?: Partial<Record<AgentBackend, string | null>>;
    },
  ) =>
    request<Preferences>('/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  systemPrompts: (backend?: AgentBackend) =>
    request<SystemPromptsResponse>(
      `/api/system-prompts${backend && backend !== 'claude-code' ? `?backend=${encodeURIComponent(backend)}` : ''}`,
    ),
  systemPrompt: (id: string) => request<SystemPromptDetail>(`/api/system-prompts/${encodeURIComponent(id)}`),
  createSystemPrompt: (input: { name: string; text: string }) =>
    request<SystemPromptInfo>('/api/system-prompts', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  updateSystemPrompt: (id: string, patch: { name?: string; text?: string }) =>
    request<SystemPromptInfo>(`/api/system-prompts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSystemPrompt: (id: string) =>
    request<{ ok: true }>(`/api/system-prompts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  sidebarCommand: (command: SidebarCommand) =>
    request<Preferences>('/api/preferences/sidebar', {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  /**
   * A model and command list belongs to the runtime that produced it. Absent
   * means Claude Code, which is what older callers get.
   */
  capabilities: (cwd: string, backend?: AgentBackend | null, options?: { warm?: boolean; refresh?: boolean }) =>
    request<Capabilities>(
      `/api/capabilities?cwd=${encodeURIComponent(cwd)}${backend ? `&backend=${encodeURIComponent(backend)}` : ''}${
        options?.warm ? '&warm=1' : ''
      }${options?.refresh ? '&refresh=1' : ''}`,
    ),
  claudeSettings: (cwd: string | null) =>
    request<ClaudeSettingsSnapshot>(`/api/claude-settings${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`),
  saveClaudeSettings: (body: {
    scope: ClaudeSettingsScope;
    cwd: string | null;
    patch?: Record<string, unknown>;
    unset?: string[];
    /** Version the edit was based on; a stale one is refused with 409. */
    ifVersion?: string | null;
  }) =>
    request<ClaudeSettingsWriteResult>('/api/claude-settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  writeClaudeSettingsFile: (body: {
    scope: ClaudeSettingsScope;
    cwd: string | null;
    text: string;
    ifVersion?: string | null;
  }) =>
    request<ClaudeSettingsWriteResult>('/api/claude-settings/file', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  claudeSettingsHistory: (scope: ClaudeSettingsScope, cwd: string | null) =>
    request<{
      scope: ClaudeSettingsScope;
      path: string;
      snapshots: { id: string; at: string; bytes: number }[];
    }>(`/api/claude-settings/history?scope=${scope}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`),
  restoreClaudeSettings: (body: {
    scope: ClaudeSettingsScope;
    cwd: string | null;
    id: string;
    ifVersion?: string | null;
  }) =>
    request<ClaudeSettingsWriteResult>('/api/claude-settings/restore', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  uploadAttachment: async (file: File | Blob, name?: string): Promise<AttachmentUpload> => {
    const token = getToken();
    const headers = new Headers();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    headers.set('Content-Type', file.type || 'application/octet-stream');
    const query = name ? `?name=${encodeURIComponent(name)}` : '';
    const response = await fetch(serverUrl(`/api/attachments${query}`), {
      method: 'POST',
      headers,
      body: file,
    });
    if (!response.ok) await parseError(response);
    return (await response.json()) as AttachmentUpload;
  },
  costSummary: (
    period: CostPeriodKind,
    start?: string,
    end?: string,
    project?: string,
    force?: boolean,
    timeZone?: 'local' | 'utc',
    limit?: number,
    offset?: number,
    sessionSort?: CostSessionSort,
    sessionOrder?: CostSortOrder,
    source?: string,
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({ period });
    if (start) query.set('start', start);
    if (end) query.set('end', end);
    if (project) query.set('project', project);
    // The day boundary is part of the query: a provider's export cuts days at
    // UTC, the page defaults to the server zone.
    if (timeZone) query.set('tz', timeZone);
    if (force) query.set('force', '1');
    if (limit) query.set('limit', String(limit));
    if (offset) query.set('offset', String(offset));
    if (sessionSort) query.set('sort', sessionSort);
    if (sessionOrder) query.set('order', sessionOrder);
    // Runtime id; omitted means every source in the ledger.
    if (source) query.set('source', source);
    return request<CostSummary>(`/api/costs/summary?${query.toString()}`, signal ? { signal } : undefined);
  },
  costStatus: () => request<CostStatus>('/api/costs/status'),
  planUsage: (force?: boolean) => request<PlanUsageSnapshot>(`/api/usage/plan${force ? '?force=1' : ''}`),
  extensions: (backend: AgentBackend, cwd: string | null) =>
    request<ExtensionsSnapshot>(
      `/api/extensions?backend=${encodeURIComponent(backend)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`,
    ),
  extensionsOverview: (backend: AgentBackend, cwd: string | null, options?: { refresh?: boolean; module?: string }) =>
    request<ExtensionsSnapshot>(
      `/api/extensions/overview?backend=${encodeURIComponent(backend)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}${
        options?.refresh ? '&refresh=1' : ''
      }${options?.module ? `&module=${encodeURIComponent(options.module)}` : ''}`,
    ),
  extensionConfig: (backend: AgentBackend, cwd: string | null) =>
    request<ExtensionConfigSnapshot>(
      `/api/extensions/config?backend=${encodeURIComponent(backend)}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}`,
    ),
  extensionModule: (backend: AgentBackend, module: string, cwd: string | null, options?: { refresh?: boolean }) =>
    request<ExtensionModuleView>(
      `/api/extensions/module?backend=${encodeURIComponent(backend)}&module=${encodeURIComponent(module)}${
        cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''
      }${options?.refresh ? '&refresh=1' : ''}`,
    ),
  pluginDetail: (backend: AgentBackend, id: string, cwd: string | null) =>
    request<PluginDetailView>(
      `/api/extensions/plugin?backend=${encodeURIComponent(backend)}&id=${encodeURIComponent(id)}${
        cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''
      }`,
    ),
  writeExtensionConfig: (requestBody: ExtensionConfigWriteRequest) =>
    request<ExtensionConfigWriteResult>('/api/extensions/config/write', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  toggleExtension: (requestBody: ExtensionToggleRequest) =>
    request<ExtensionMutationResult>('/api/extensions/toggle', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  uninstallExtension: (requestBody: ExtensionUninstallRequest) =>
    request<ExtensionMutationResult>('/api/extensions/uninstall', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  reloadExtensions: (requestBody: ExtensionReloadRequest) =>
    request<ExtensionMutationResult>('/api/extensions/reload', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  mcpServerConfig: (backend: AgentBackend, name: string, cwd: string | null) =>
    request<McpServerConfig>(
      `/api/extensions/mcp?backend=${encodeURIComponent(backend)}&name=${encodeURIComponent(name)}${
        cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''
      }`,
    ),
  writeMcpServer: (requestBody: McpServerWriteRequest) =>
    request<ExtensionMutationResult>('/api/extensions/mcp/write', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  removeMcpServer: (requestBody: McpServerRemoveRequest) =>
    request<ExtensionMutationResult>('/api/extensions/mcp/remove', {
      method: 'POST',
      body: JSON.stringify(requestBody),
    }),
  skillContent: (backend: AgentBackend, filePath: string, cwd: string | null) =>
    request<SkillContent>(
      `/api/extensions/skill?backend=${encodeURIComponent(backend)}&path=${encodeURIComponent(filePath)}${
        cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''
      }`,
    ),
  files: (cwd: string, dir = '.') =>
    request<FileListing>(`/api/files?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(dir)}`),
  readFile: (cwd: string, filePath: string) =>
    request<FileContent>(`/api/files/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(filePath)}`),
  /**
   * The absolute path a prose reference names. Resolution matches preview and
   * open, so "copy path" copies the file that a click would actually open.
   */
  resolveFilePath: (cwd: string, filePath: string) =>
    request<{ path: string }>(`/api/files/resolve?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(filePath)}`),
  /** Select the file in the host file manager without launching it. */
  revealFile: (cwd: string, filePath: string) =>
    request<{ ok: true }>('/api/files/reveal', {
      method: 'POST',
      body: JSON.stringify({ cwd, path: filePath }),
    }),
  searchFiles: (cwd: string, query: string, limit = 50) =>
    request<FileSearchResult>(
      `/api/files/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}&limit=${limit}`,
    ),
  /**
   * Open a file with the host's default application. Web documents answer
   * `needsConfirmation` first; the caller repeats the request with `confirmed`.
   */
  openFile: (cwd: string, filePath: string, confirmed = false) =>
    request<{ ok: true; revealed?: boolean; needsConfirmation?: 'web_document' }>('/api/files/open', {
      method: 'POST',
      body: JSON.stringify({ cwd, path: filePath, ...(confirmed ? { confirmed: true } : {}) }),
    }),
  gitStatus: (cwd: string) => request<GitStatus>(`/api/git/status?cwd=${encodeURIComponent(cwd)}`),
  gitDiff: (cwd: string, filePath?: string) =>
    request<GitDiff>(
      `/api/git/diff?cwd=${encodeURIComponent(cwd)}${filePath ? `&path=${encodeURIComponent(filePath)}` : ''}`,
    ),
};

export interface DiagnosticsLogsParams {
  source?: ServerLogSource;
  /** Minimum severity. */
  level?: ServerLogLevel;
  /** Matches any of runId / sessionId / connectionId / clientId / deviceId. */
  id?: string;
  runId?: string;
  sessionId?: string;
  connectionId?: string;
  clientId?: string;
  deviceId?: string;
  msg?: string;
  since?: string;
  until?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface DiagnosticsExportParams {
  sources?: readonly ServerLogSource[];
  since?: string;
  until?: string;
  signal?: AbortSignal;
}

export interface DiagnosticsExportFile {
  blob: Blob;
  filename: string;
}

/** Status of the log level, log directory and owner controls. Any device may read. */
export function getDiagnosticsStatus(): Promise<DiagnosticsStatus> {
  return request<DiagnosticsStatus>('/api/diagnostics/status');
}

/** Owner-only: start the temporary diagnostic override or restore the baseline. */
export function setLogLevel(body: SetLogLevelRequest): Promise<DiagnosticsStatus> {
  return request<DiagnosticsStatus>('/api/diagnostics/log-level', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Recent log lines from one source, newest first. Any device may read. */
export function getDiagnosticsLogs(params: DiagnosticsLogsParams = {}): Promise<ServerLogsResponse> {
  const query = new URLSearchParams();
  if (params.source) query.set('source', params.source);
  if (params.level) query.set('level', params.level);
  if (params.id) query.set('id', params.id);
  if (params.runId) query.set('runId', params.runId);
  if (params.sessionId) query.set('sessionId', params.sessionId);
  if (params.connectionId) query.set('connectionId', params.connectionId);
  if (params.clientId) query.set('clientId', params.clientId);
  if (params.deviceId) query.set('deviceId', params.deviceId);
  if (params.msg) query.set('msg', params.msg);
  if (params.since) query.set('since', params.since);
  if (params.until) query.set('until', params.until);
  if (params.limit != null) query.set('limit', String(params.limit));
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return request<ServerLogsResponse>(`/api/diagnostics/logs${suffix}`, { signal: params.signal });
}

function exportFilename(disposition: string | null): string {
  const match = disposition ? /filename="?([^";]+)"?/i.exec(disposition) : null;
  return match?.[1] ?? 'hermit-diagnostics.jsonl.gz';
}

/**
 * Owner-only: download the redacted gzip NDJSON bundle. The token stays in the
 * request header; the response's filename comes from Content-Disposition.
 */
export async function exportDiagnostics(params: DiagnosticsExportParams = {}): Promise<DiagnosticsExportFile> {
  const query = new URLSearchParams();
  if (params.sources && params.sources.length > 0) query.set('sources', params.sources.join(','));
  if (params.since) query.set('since', params.since);
  if (params.until) query.set('until', params.until);
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('X-Hermit-Client', clientId);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const response = await fetch(serverUrl(`/api/diagnostics/export${suffix}`), {
    headers,
    signal: params.signal,
  });
  if (!response.ok) await parseError(response);
  return {
    blob: await response.blob(),
    filename: exportFilename(response.headers.get('content-disposition')),
  };
}

export function imageUrl(image: ImageRef): string {
  return serverAssetUrl(image.url);
}

/**
 * Trade the stored key for a one-shot ticket the WebSocket handshake can
 * carry. The long-lived key never appears in a socket URL.
 */
export async function createWsTicket(signal?: AbortSignal, client?: WsClientDescriptor): Promise<string> {
  const result = await request<{ ticket: string }>('/api/ws-ticket', {
    method: 'POST',
    signal,
    ...(client ? { body: JSON.stringify({ client }) } : {}),
  });
  return result.ticket;
}

/**
 * Which window opened a socket, for server diagnostics only. The `clientId`
 * is the same per-tab value HTTP requests already carry; the app and version
 * identify the shell (native mobile or desktop), falling back to a browser.
 */
export function clientDescriptor(): WsClientDescriptor {
  const mobile = getMobileBridge();
  if (mobile) {
    const appVersion = typeof mobile.appVersion === 'string' && mobile.appVersion ? mobile.appVersion : undefined;
    return {
      clientId,
      app: mobile.platform === 'ios' ? 'ios' : 'android',
      ...(appVersion ? { appVersion } : {}),
    };
  }
  const desktop =
    typeof window !== 'undefined'
      ? (window as unknown as { hermitDesktop?: { appVersion?: unknown } }).hermitDesktop
      : undefined;
  if (desktop) {
    const appVersion = typeof desktop.appVersion === 'string' && desktop.appVersion ? desktop.appVersion : undefined;
    return { clientId, app: 'desktop', ...(appVersion ? { appVersion } : {}) };
  }
  return { clientId, app: 'web' };
}
