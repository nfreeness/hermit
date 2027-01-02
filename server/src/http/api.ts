import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import express, { Router } from 'express';
import type { Request, Response } from 'express';
import type {
  AgentBackend,
  AgentBackendInfo,
  BackendSelection,
  BackgroundTaskInfo,
  Capabilities,
  ContentOrder,
  ClientLogResponse,
  DiagnosticsStatus,
  Item,
  Preferences,
  ServerLogLevel,
  ServerLogsResponse,
  ServerLogSource,
  ServerMsg,
  SessionActivity,
  SessionChanges,
  SessionDetail,
  SessionDetailDelta,
  SessionSummary,
  SessionTailSkipReason,
  ServerErrorCode,
  SetLogLevelRequest,
  SidebarCommand,
  TaskInventory,
} from '@hermit/protocol';
import {
  AGENT_BACKENDS,
  BASELINE_PROTOCOL_EPOCH,
  compareOrder,
  isOrder,
  isEffortLevel,
  isKnownEffortLevel,
  LOG_SCOPES,
  PROTOCOL_EPOCH,
  SERVER_LOG_SOURCES,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';
import { MAX_SEARCH_PAGE_SIZE } from '@hermit/protocol/search';
import { SIDEBAR_LIMITS } from '@hermit/protocol';
import { markPendingToolsRunning } from './pending-tools.js';
import { sendError } from './errors.js';
import { waitForDrain } from './backpressure.js';
import {
  BOOT_ID,
  CLIENT_LOG_FILE,
  DESKTOP_LOG_FILE,
  SERVER_LOG_FILE,
  createLogger,
  isServerLogLevel,
  isServerLogSource,
  normalizeLogLimit,
  parseLogCursor,
  readLogsWithMeta,
  type LogCursor,
} from '../logging/index.js';
import { runDiagnosticsExport } from '../logging/diagnostics-export.js';
import { LOG_LEVELS, type Logger } from '../logging/logger.js';
import {
  ClientLogRateLimiter,
  ClientLogWriter,
  defaultClientLogFile,
  validateClientLogEvent,
  validateClientLogRequest,
} from '../logging/client-log.js';
import {
  DEFAULT_DIAGNOSTIC_MODULES,
  MAX_OVERRIDE_TTL_SECONDS,
  MIN_OVERRIDE_TTL_SECONDS,
  clearLogLevelOverride,
  getLogLevelStatus,
  logLevelController,
  setLogLevelOverride,
} from '../logging/config.js';
import { CodedError, errorMessage } from '../coded-error.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import type { ExportActivity } from '../runner/idle.js';
import type { RunManager } from '../agent/run-manager.js';
import {
  backendOfSession,
  effortAllowedForBackend,
  harnessForBackend,
  listBackends,
  subagentProviderForSession,
} from '../agent/registry.js';
import { PromptStoreError, type PromptStore } from '../agent/system-prompts.js';
import type { ServerRuntime } from '../state/instance.js';
import { capabilitiesAreStale, getCapabilities } from '../agent/capabilities.js';
import { hasInventorySource, readInventory } from '../agent/inventory.js';
import { canonicalPath, canonicalPathAsync } from '../claude/fsutil.js';
import { createProjectResolver, validateProjectMerge } from '../claude/project-merge.js';
import { worktrees } from '../claude/worktree-root.js';
import { externalSessions, externalSessionsFresh } from '../claude/session-registry.js';
import { externalWaitingEpisode, isInteractiveWaiting } from '../claude/waiting.js';
import {
  deleteSessionAction,
  deleteSessionRecord,
  forkSessionAction,
  preparePlanApprovalAction,
  relocateSessionAction,
  renameSessionAction,
  type SessionActionDeps,
} from '../claude/session-actions.js';
import type { TranscriptSource } from '../agent/transcript.js';
import { invalidateSession, sessionFilePath } from '../claude/store.js';
import { readTurnDurations, refreshTurnDurations } from '../state/turn-durations.js';
import { parserVersionFor, supportsFeature } from '../agent/registry.js';
import { sessionOriginSummary, withOriginRecords } from '../agent/session-records.js';
import { sessionResumeTimesAsync } from '../claude/subagents.js';
import { readTranscriptRow, withoutInternalRaw } from './internal-raw.js';
import {
  OUTLINE_PAGE_LIMIT_MAX,
  OutlineProjectionCache,
  buildOutlinePage,
  buildOutlineProjection,
  emptyOutlineProjection,
  outlineEtag,
  type OutlineProjection,
} from '../transcript/outline.js';
import { transcriptFileVersionAsync } from '../transcript/detail-etag.js';
import { turnDiffForReview, withSubagentChangesAsync } from '../claude/turn-review.js';
import {
  HOME,
  LOGS_DIR,
  PORT,
  STATE_DIR,
  ConfigBackupUnavailableError,
  ConfigRecoveryPendingError,
  applyConfigRecovery,
  applySidebarCommand,
  assertConfigWritable,
  bumpPreferencesRevision,
  getPreferences,
  loadConfig,
  isPermissionMode,
  normalizeAppearance,
  normalizeDisplay,
  normalizeHiddenProjects,
  normalizeLastSelection,
  normalizeNotifications,
  normalizePinnedBackends,
  normalizeProjectMerges,
  normalizeShortcuts,
  pruneSessionFromSidebar,
  removePinnedOrderEntry,
  savePreferences,
  updateConfig,
  CLAUDE_PROJECTS_DIR,
} from '../config.js';
import type { PreferencesPatch, SidebarCommandError } from '../config.js';
import {
  allSessionStates,
  clearRewoundUnread,
  clearUnreadForSessions,
  clearUnreadIfMatches,
  clearWaitingAckForSessions,
  getSessionState,
  setArchived,
  setPinned,
  setSessionEffort,
  setSessionFastMode,
  setSessionModel,
  setSessionUltracode,
  setSessionProjectPath,
  setUnread,
  sessionStatesSnapshot,
  setWaitingAck,
} from '../state/app-state.js';
import { readAttachmentAsync, saveAttachmentBufferAsync } from '../state/attachments.js';
import { sessionExportFilename } from '@hermit/export/meta';
import {
  finalizePrepareExport,
  parseExportQuery,
  prepareSessionExportAsync,
  requestOrigin,
  streamSessionExport,
  transcriptVersionForSummaryAsync,
  writeExportChunk,
} from './session-export.js';
import { extensionIconRefAsync, readExtensionIconAsync } from '../extensions/icons.js';
import { clearTaskInventory, markStaleTasks, readTaskInventory } from '../state/task-inventory.js';
import { deviceConnections, onlineDevices, visibleDevices } from '../state/connections.js';
import {
  LEGACY_DEVICE_ID,
  addDevice,
  describeIdentity,
  deviceById,
  deviceLimitReached,
  devicesUnavailable,
  labelFromUserAgent,
  listDevices,
  renameDevice,
  sanitizeLabel,
  type DeviceRecord,
} from '../state/devices.js';
import {
  clearPairingCode,
  consumePairingCode,
  createPairingCode,
  noteSecretFailure,
  pairingRequiresSecret,
  verifyPairingCode,
} from '../state/pairing.js';
import { markProbeFailed, publicMode } from '../state/public-access.js';
import { audit } from '../state/audit.js';
import { costsRouter } from '../costs/router.js';
import { usageRouter } from '../usage/router.js';
import { searchSessions } from '../search/session-index.js';
import {
  applySessionTitle,
  attachSessionTitleKey,
  captureSessionContentOrder,
  clearModelTail,
  indexHeader,
  loadModelTail,
  refreshReadModelSession,
  resolveFullTailMeta,
  readModelTail,
  readModelStatus,
  storeModelTailMeta,
} from '../read-model/index.js';
import { resolveCodexTitleForSession } from '../codex/rollout/display-title.js';
import { refreshCodexNames } from '../codex/rollout/names.js';
import { projectGroupPathsAsync } from '../read-model/model.js';
import {
  currentDetailEpoch,
  fetchSessionTail,
  buildIndependentStateFrame,
  skipScopeFor,
  retryAfterMsFor,
} from '../transcript/tail-service.js';
import { normalizeTailWindowRequest } from '../transcript/tail-window.js';
import {
  boundSelectedItem,
  fitBoundedSelection,
  selectBoundedItems,
  type BoundedSelection,
} from '../transcript/bounded-detail.js';
import { consumeStateGap } from '../transcript/state-gaps.js';
import {
  buildDetailResponse,
  transformDetailItem,
  type DetailPipelineResponse,
} from '../transcript/detail-pipeline.js';
import { getDetailVersions, transcriptVersionInputsAsync } from '../transcript/detail-version.js';
import { noteUnreadCancelled } from '../state/unread-tail.js';
import { TAIL_FRAME_MAX_BYTES } from '../transcript/tail-projection.js';
import { TAIL_LIMIT, TAIL_MAX_BYTES } from '../transcript/tail-ring.js';
import { extensionsRouter } from '../claude/extensions-router.js';
import {
  authenticate,
  clientAddress,
  identityOf,
  isLocalRequest,
  isLocalOwnerHeaderRequest,
  isOwnerRequest,
  isRetiredOwnerRequest,
  mayRevokeDevice,
  tokenFromRequest,
} from './auth.js';
import { issueWsTicket, sanitizeWsClient } from '../state/ws-tickets.js';
import { filesRouter } from './files.js';
import { requestActor } from './request-log.js';
import { gitRouter } from './git.js';
import { claudeSettingsRouter } from './claude-settings-router.js';
import { parseDefaultsBody, parseShortcutPatch } from './preferences-patch.js';
import { remoteStatus } from './remote.js';
import { probeTailscale, type TailscalePeer } from '../remote/probe.js';
import { registeredProjectPathAsync, resolveUserPath } from './paths.js';
import { openPathInSystem, revealPathInSystem, shouldRevealInsteadOfOpen } from './shell.js';
import { sendJson } from './send.js';
import {
  recordSessionsChangesBuildEnd,
  recordSessionsChangesBuildStart,
  recordSessionsChangesCoalesced,
  recordSessionsChangesProjectsCall,
  recordSessionsChangesRequest,
  sessionsChangesFlightKey,
} from './sessions-changes-stats.js';
import { mutatedItems } from './delta-items.js';
import type { ForkPlanInternal, SessionControlService } from '../agent/session-control.js';
import { codexControlErrorCode } from '../codex/control.js';
import { resolvePageQuery, sessionPage } from './session-page.js';
import { settleStaleTasks, writerStartedAt } from './stale-tasks.js';
import {
  mergeSummaryFromSnapshot,
  sessionTaskViewFromSnapshot,
  settleSnapshotTasks,
  stripStateDerivedFields,
  type TranscriptDynamicSnapshot,
} from '../transcript/detail-merge.js';
import { captureDynamicSnapshot, captureDynamicSnapshotWithOrder } from '../transcript/dynamic-snapshot.js';
import {
  captureDetailEtagSnapshotAsync,
  detailEtagForAsync,
  detailEtagFromSnapshot,
} from '../transcript/detail-etag.js';
import {
  InteractiveCanceledError,
  InteractiveJobError,
  InteractivePoolUnavailableError,
  InteractiveQueueFullError,
  type InteractivePool,
} from '../transcript/interactive-pool.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import type { ServerPerfSnapshot } from '../observability/perf.js';

interface ApiDeps {
  runManager: RunManager;
  transcript: TranscriptSource;
  /** Prompt library and per-session bindings; the composition root owns it. */
  prompts: PromptStore;
  broadcast: (message: ServerMsg) => void;
  /** `reparse: false` for app-state/config changes that do not touch a jsonl. */
  notifySessionsChanged: (ids: string[], options?: { reparse?: boolean }) => void;
  /** Current `sessions_changed` revision, for stale-response protection. */
  sessionsRevision?: () => number;
  runtime: ServerRuntime;
  /** Test seam: reveal a resolved path instead of asking the host's file manager. */
  revealPath?: (target: string) => Promise<void>;
  /** Test seam for the native session actions' runtime requests. */
  sessionActionDeps?: SessionActionDeps;
  /** Replace the access token and drop every session the old one authorized. */
  /** `presented` is the token the request authenticated with, if any. */
  rotateAccessToken: (presented: string | null) => Promise<{ token: string }>;
  /** Remove one paired key and everything it authorized. Null when unknown. */
  revokeDevice: (id: string) => Promise<{ closed: number; runs: number; terminals: number } | null>;
  /**
   * Force a fresh public-entry probe before minting a pairing code: whether a
   * six-digit code is enough is decided at that moment, not from a stale cache.
   */
  refreshPublicMode: () => Promise<unknown>;
  /**
   * Remote-access status. Production wires it through the Supervisor in
   * supervised mode; tests/legacy fall back to the in-process probe.
   */
  remoteStatus?: (owner: string, port: number, force: boolean) => Promise<unknown>;
  /** Closed W0 observation: present only when `HERMIT_PERF_OBSERVE=1`. */
  perfSnapshot?: () => ServerPerfSnapshot;
  /**
   * Interactive transcript worker pool. Production wires it; tests without it
   * keep the synchronous fake-transcript path. When present, detail reads
   * never parse on the main thread and pool failure is an explicit retryable
   * error, never a main-thread fallback.
   */
  interactivePool?: InteractivePool;
  /** Unified session occupancy service; absent only in legacy tests. */
  controls?: SessionControlService;
  /** Test seam: override the client log file (`null` disables the sink). */
  clientLogFile?: string | null;
  /** Test seam: logger that receives `client_log_rejected` audit lines. */
  clientLogAudit?: Logger;
  /** In-memory terminal count including windows still inside their grace window. */
  activeTerminals?: () => number;
  /** Tracks in-flight transcript export streams for the Runner idle criteria. */
  exportActivity?: ExportActivity;
  /** Trigger the graceful shutdown after the stop response was sent. */
  requestStop?: (info: ServerStopInfo) => void;
  /** Test seam: logger that receives stop route events. */
  stopLog?: Logger;
  /** Test switch; default reads HERMIT_PROTOCOL_V2 (off unless explicitly set). */
  protocolV2?: boolean;
  /** Supervised API boot: fold per-role logs into diagnostics exports. */
  supervised?: boolean;
}

export interface ServerStopInfo {
  confirmed: boolean;
  /** Present only for a deferred server upgrade (`'switch'`); ordinary stops omit it. */
  intent?: 'switch';
  activeRuns: number;
  activeTasks: number;
  activeTerminals: number;
}

function peerOf(address: string | null, peers: TailscalePeer[]): TailscalePeer | null {
  if (!address) return null;
  return peers.find((peer) => peer.addresses.includes(address)) ?? null;
}

/** Tailscale prints OS names as identifiers ("macos", "android"). */
const OS_LABELS: Record<string, string> = {
  ios: 'iOS',
  ipados: 'iPadOS',
  android: 'Android',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
};

function displayOs(os: string | null): string | null {
  if (!os) return null;
  return OS_LABELS[os.trim().toLowerCase()] ?? os;
}

/**
 * The device record minus its `hash`: that is the credential verifier. The
 * rest is what the settings list shows. Three sources of identity, weakest
 * first: the user agent the device claims, the source address the server saw,
 * and the tailnet peer that address belongs to (a name the owner chose).
 */
function deviceView(device: DeviceRecord, online: Set<string>, visible: Set<string>, peers: TailscalePeer[]) {
  const live = deviceConnections(device.id);
  // An online device may have moved since pairing; the freshest live socket is
  // truer. `deviceConnections` is insertion-ordered, so the last one is newest.
  const latest = live[live.length - 1];
  const address = latest?.address ?? device.address;
  const local = latest ? latest.local : device.local;
  const peer = local ? null : peerOf(address, peers);
  const identity = describeIdentity(device, peer?.os ?? null);
  // The stored label is the pairing default until the owner renames it. The
  // default is frozen at pairing (`autoLabel`): comparing against the current
  // user agent would misread a device whose agent changed since then as
  // owner-renamed. `renamed` covers the case where the owner typed the default
  // text itself. Records from before both fields fall back to the old guess.
  const storedDefault = device.autoLabel ?? labelFromUserAgent(device.userAgent);
  const untouched = !device.renamed && device.label === storedDefault;
  return {
    id: device.id,
    label: untouched ? identity.autoLabel : device.label,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
    online: online.has(device.id),
    /** Connected *and* in the foreground; `online` alone can be a locked phone. */
    visible: visible.has(device.id),
    address,
    local,
    platform: identity.platform,
    browser: identity.browser,
    host: peer?.hostName ?? null,
    os: displayOs(peer?.os ?? null),
    connections: live.length,
  };
}

/**
 * Whether the session still owns a live process. `isRunning` is the Hermit run;
 * an external CLI counts while its process exists, including one waiting on a
 * prompt or sitting idle between turns — it still owns the background tasks it
 * started, so their rows must not be settled as stale.
 */
function sessionIsLive(id: string, runManager: RunManager): boolean {
  // isRunning, not isWorking: a run paused on background tasks still owns its
  // process and its subagents are still alive.
  return runManager.isRunning(id) || externalSessions().get(id)?.alive === true;
}

const INTERNAL_RAW_LIMIT = 16_000;

/**
 * The start of the writer that owns the session. A Hermit run is the precise
 * boundary; for an external process the registry's start time plays the same
 * role. Agents and tasks older than that writer died with the previous one and
 * must not inherit the new writer's liveness.
 */
function sessionOwnerStartedAt(id: string, runManager: RunManager): string | null {
  return writerStartedAt(runManager.runStartedAt(id), externalSessions().get(id) ?? null);
}

/**
 * The task list a session detail shows. The live run is the strongest
 * evidence, the persisted inventory covers a restarted server, and the
 * transcript adds the long history (it is all a Claude session written by
 * another app has). A persisted `running` record with no live run cannot be
 * proven to still exist, so it is marked unknown rather than reviving work
 * whose process is gone.
 */
function sessionTaskView(
  id: string,
  transcriptTasks: BackgroundTaskInfo[] | undefined,
  runManager: RunManager,
): { tasks?: BackgroundTaskInfo[]; tasksStale: boolean } {
  const live = runManager.taskSnapshot(id);
  const stored = readTaskInventory(id);
  const snapshot: TranscriptDynamicSnapshot = {
    state: {},
    external: null,
    run: {
      isWorking: runManager.isWorking(id),
      isRunning: runManager.isRunning(id),
      runStartedAt: runManager.runStartedAt(id),
      sessionActivity: runManager.sessionActivity(id),
      taskSnapshot: live,
    },
    promptBinding: null,
    liveActivity: null,
    taskInventory: stored ?? null,
    projectionListed: true,
    originSummary: null,
    live: runManager.isRunning(id),
    ownerStartedAt: runManager.runStartedAt(id),
    recordedBackend: null,
  };
  return sessionTaskViewFromSnapshot(transcriptTasks, snapshot);
}

function mergeSummary(
  summary: SessionSummary,
  state: ReturnType<typeof getSessionState>,
  working: boolean,
  held: boolean,
  prompts: PromptStore,
  liveActivity: SessionActivity | null = null,
  controls?: SessionControlService,
): SessionSummary {
  // Fence the row's dynamic snapshot with the order allocated before reading
  // live state, so any later state push necessarily carries a newer order.
  const stateOrder = getDetailVersions().nextStateOrder();
  const externalRow = externalSessions().get(summary.id) ?? null;
  const external = externalRow
    ? {
        alive: externalRow.alive,
        busy: externalRow.busy,
        held: externalRow.held,
        source: externalRow.source,
        pid: externalRow.pid,
        statusUpdatedAt: externalRow.statusUpdatedAt,
        waitingFor: externalRow.waitingFor,
        startedAt: externalRow.startedAt,
      }
    : null;
  const control = controls?.current(summary.id) ?? null;
  const snapshot: TranscriptDynamicSnapshot = {
    state,
    external,
    run: {
      isWorking: working,
      isRunning: held,
      runStartedAt: null,
      sessionActivity: null,
      taskSnapshot: null,
    },
    promptBinding: prompts.bindingForSummary(summary.id, state.backend ?? summary.backend) ?? null,
    liveActivity,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live: held || external?.alive === true,
    ownerStartedAt: null,
    recordedBackend: state.backend ?? null,
    control,
    backgroundOwned: control?.holder === 'background',
  };
  const merged = mergeSummaryFromSnapshot(summary, snapshot, snapshot.backgroundOwned === true);
  return { ...merged, stateOrder };
}

/**
 * Express 4 does not catch a rejected promise from a route handler. Every
 * async mutation now takes the cross-process config/state lock, which can
 * reject (timeout, disk error); without this the request would hang forever.
 */
const RECOVERY_ERROR_CODES = new Set([
  'config_recovery_pending',
  'config_recovery_stale',
  'config_not_adoptable',
  'config_backup_unavailable',
  'config_revision_limit_reached',
]);

function sendConfigError(res: Response, error: CodedError): boolean {
  if (!RECOVERY_ERROR_CODES.has(error.code)) return false;
  const extra: Record<string, unknown> = {};
  if (error instanceof ConfigBackupUnavailableError) extra.backupDir = error.backupDir;
  sendError(res, 409, error.code, errorMessage(error), extra);
  return true;
}

/** Map interactive-pool failures to their explicit retryable HTTP contracts. */
function sendInteractiveError(res: Response, error: unknown): boolean {
  if (error instanceof InteractivePoolUnavailableError || error instanceof InteractiveQueueFullError) {
    sendError(res, 503, error.code, 'transcript worker temporarily unavailable');
    return true;
  }
  if (error instanceof InteractiveCanceledError) {
    // Client cancellation (view switch, navigation, closed tab) is a normal
    // interruption, not a server failure: use the same 499 empty-body abort
    // contract as the file/git routes and never log it as a 5xx error.
    if (error.reason === 'session' && !res.headersSent && !res.writableEnded && !res.destroyed) {
      // A server-side cancel (for example session switch or delete) can reach
      // a still-connected caller; give it a parseable non-5xx response instead
      // of an empty 499 it cannot translate.
      sendError(res, 409, 'transcript_job_canceled', 'transcript job canceled');
      return true;
    }
    if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(499).end();
    else if (!res.destroyed) res.destroy();
    return true;
  }
  if (error instanceof InteractiveJobError) {
    const changed = error.code === 'transcript_changed';
    sendError(res, changed ? 409 : 502, changed ? 'transcript_changed' : 'transcript_job_failed', error.message);
    return true;
  }
  return false;
}

function bindAbort(req: Request, res: Response): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  req.on('aborted', onAbort);
  res.on('close', onAbort);
  return {
    signal: controller.signal,
    cleanup: () => {
      req.off('aborted', onAbort);
      res.off('close', onAbort);
    },
  };
}

/**
 * Express 4 does not catch a rejected promise from a route handler. Every
 * async mutation now takes the cross-process config/state lock, which can
 * reject (timeout, disk error); without this the request would hang forever.
 */
function asyncRoute<P = Record<string, string>>(
  handler: (req: Request<P>, res: Response) => Promise<unknown>,
): (req: Request<P>, res: Response) => void {
  return (req, res) => {
    void handler(req, res).catch((error: unknown) => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (error instanceof CodedError && sendConfigError(res, error)) return;
      if (sendInteractiveError(res, error)) return;
      sendError(res, 500, 'internal_error', error instanceof Error ? error.message : '服务器内部错误');
    });
  };
}

/** One query parameter: undefined when absent/empty, null when repeated. */
function singleQueryValue(req: Request, name: string): string | undefined | null {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  return value === '' ? undefined : value;
}

/** ISO 8601 with offset; matches the diagnostics log query's accepted shape. */
function parseIsoQueryTime(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

type SetLogLevelParseResult = { ok: true; request: SetLogLevelRequest } | { ok: false; error: string };

function parseSetLogLevelRequest(body: unknown): SetLogLevelParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  const record = body as Record<string, unknown>;
  if (record.mode === 'base') {
    const extras = Object.keys(record).filter((key) => key !== 'mode');
    if (extras.length > 0) return { ok: false, error: `mode=base 不接受其他字段：${extras.join(', ')}` };
    return { ok: true, request: { mode: 'base' } };
  }
  if (record.mode !== 'diagnostic') {
    return { ok: false, error: 'mode 必须是 diagnostic 或 base' };
  }
  const extras = Object.keys(record).filter(
    (key) => key !== 'mode' && key !== 'ttlSeconds' && key !== 'default' && key !== 'modules',
  );
  if (extras.length > 0) return { ok: false, error: `未知字段：${extras.join(', ')}` };

  const request: SetLogLevelRequest = { mode: 'diagnostic' };
  if (record.ttlSeconds !== undefined) {
    const ttl = record.ttlSeconds;
    if (
      typeof ttl !== 'number' ||
      !Number.isInteger(ttl) ||
      ttl < MIN_OVERRIDE_TTL_SECONDS ||
      ttl > MAX_OVERRIDE_TTL_SECONDS
    ) {
      return {
        ok: false,
        error: `ttlSeconds 必须是 ${MIN_OVERRIDE_TTL_SECONDS}–${MAX_OVERRIDE_TTL_SECONDS} 之间的整数`,
      };
    }
    request.ttlSeconds = ttl;
  }
  if (record.default !== undefined) {
    if (typeof record.default !== 'string' || !isServerLogLevel(record.default)) {
      return { ok: false, error: 'default 必须是 debug、info、warn 或 error' };
    }
    request.default = record.default;
  }
  if (record.modules !== undefined) {
    if (!record.modules || typeof record.modules !== 'object' || Array.isArray(record.modules)) {
      return { ok: false, error: 'modules 必须是对象' };
    }
    const modules: Record<string, ServerLogLevel> = {};
    for (const [scope, level] of Object.entries(record.modules as Record<string, unknown>)) {
      if (!(LOG_SCOPES as readonly string[]).includes(scope)) {
        return { ok: false, error: `未知日志模块：${scope}` };
      }
      if (typeof level !== 'string' || !isServerLogLevel(level)) {
        return { ok: false, error: `模块 ${scope} 的日志级别无效` };
      }
      modules[scope] = level;
    }
    request.modules = modules;
  }
  return { ok: true, request };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function diagnosticsStatus(req: Request): Promise<DiagnosticsStatus> {
  return {
    logLevel: getLogLevelStatus(),
    logDir: LOGS_DIR,
    canControl: isOwnerRequest(req),
    // Client events are accepted by this server and written to client.jsonl;
    // the desktop shell writes desktop.log independently, so it is available
    // once that file exists.
    sources: { server: true, client: true, desktop: await pathExists(DESKTOP_LOG_FILE) },
  };
}

export function apiRouter(deps: ApiDeps): Router {
  const router = Router();
  const { prompts } = deps;
  const knownProjects = () => deps.transcript.knownProjectPaths();
  const clientLogWriter = new ClientLogWriter({
    file: deps.clientLogFile !== undefined ? deps.clientLogFile : defaultClientLogFile(),
    bootId: BOOT_ID,
  });
  const clientLogLimiter = new ClientLogRateLimiter();
  const clientLogAudit = deps.clientLogAudit ?? createLogger({}, 'http');
  const diagnosticsLog = createLogger({}, 'http');
  const stopLog = deps.stopLog ?? diagnosticsLog;
  const protocolV2On = (): boolean => deps.protocolV2 ?? protocolV2Enabled(diagnosticsLog);
  const protocolEpoch = (): number => (protocolV2On() ? PROTOCOL_EPOCH : BASELINE_PROTOCOL_EPOCH);
  const stopCounts = () => ({
    activeRuns: deps.runManager.openRunCount(),
    activeTasks: deps.runManager.activeTaskCount(),
    activeTerminals: deps.activeTerminals?.() ?? 0,
  });
  const outlineCache = new OutlineProjectionCache();
  const auditClientLog = (
    deviceId: string,
    clientId: string | undefined,
    reason: 'malformed' | 'rate_limited',
    extra: Record<string, unknown> = {},
  ): void => {
    if (!clientLogLimiter.shouldAudit(deviceId)) return;
    const bindings: Record<string, unknown> = { deviceId };
    if (clientId) bindings.clientId = clientId;
    clientLogAudit.child(bindings).warn('client_log_rejected', { reason, ...extra });
  };

  const sendUnknown = (res: Response): void => {
    res.setHeader('Retry-After', '1');
    sendError(res, 503, 'session_state_unknown', '暂时无法确认会话状态，请稍后再试。');
  };

  const guardWritable = async (res: Response, sessionId: string): Promise<boolean> => {
    const controls = deps.controls;
    if (!controls) return true;
    const guard = await controls.assertWritable(sessionId);
    if (guard.status === 'held') {
      sendError(res, 409, 'session_controlled', '会话正在被占用，暂时不能在这里继续。');
      return false;
    }
    if (guard.status === 'unknown') {
      sendUnknown(res);
      return false;
    }
    return true;
  };

  const notifySessionMetadataChanged = (ids: string[]): void => {
    try {
      deps.notifySessionsChanged(ids, { reparse: false });
    } catch (error) {
      diagnosticsLog.warn('session_metadata_notify_failed', {
        sessionIds: ids,
        error: errorMessage(error),
      });
    }
  };

  /** Per-session FIFO for native rename/relocate write-through and follow-up work. */
  const sessionActionQueues = new Map<string, Promise<void>>();
  const enqueueSessionAction = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const previous = sessionActionQueues.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    sessionActionQueues.set(sessionId, tail);
    void tail.then(() => {
      if (sessionActionQueues.get(sessionId) === tail) sessionActionQueues.delete(sessionId);
    });
    return run;
  };

  /**
   * Display title for a Codex pool detail request. The worker already carries
   * the rollout fallback, so return undefined when there is no override/name;
   * clearing an override broadcasts metadata without scheduling a reparse.
   */
  const codexPoolDisplayTitle = (sessionId: string): string | undefined => {
    try {
      const resolved = resolveCodexTitleForSession(sessionId, '');
      if (resolved.cleared) notifySessionMetadataChanged([sessionId]);
      return resolved.title || undefined;
    } catch (error) {
      diagnosticsLog.warn('session_title_resolve_failed', {
        sessionId,
        error: errorMessage(error),
      });
      return undefined;
    }
  };

  const ACTION_ERROR_STATUS: Partial<Record<ServerErrorCode, number>> = {
    session_controlled: 409,
    session_state_unknown: 503,
    session_fork_unavailable: 409,
    session_fork_changed: 409,
    session_job_state_changed: 409,
    session_background_dirty: 409,
    session_background_action_failed: 502,
  };

  const codeOfError = (error: unknown): string | null => {
    if (error instanceof CodedError) return error.code;
    if (error && typeof error === 'object') {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
    return null;
  };

  const sendSessionActionError = async (
    res: Response,
    error: unknown,
    sessionId: string,
    options: { fork?: boolean } = {},
  ): Promise<boolean> => {
    const controls = deps.controls;
    const message = errorMessage(error);
    const errorCode = codeOfError(error);
    let code: ServerErrorCode | null = null;
    const nativeCode = codexControlErrorCode(error);
    if (errorCode && ACTION_ERROR_STATUS[errorCode as ServerErrorCode] !== undefined) {
      code = errorCode as ServerErrorCode;
    } else if (nativeCode) {
      code = nativeCode;
      if (nativeCode === 'session_controlled') {
        await controls?.refreshOccupancy(sessionId).catch(() => undefined);
      }
    } else if (
      options.fork &&
      ((error && typeof error === 'object' && (error as { name?: unknown }).name === 'TelemetrySafeError') ||
        /unknown message|no message|message .*not found|not found.*message/i.test(message))
    ) {
      code = 'session_fork_changed';
    }
    if (!code) return false;
    if (options.fork && code === 'session_fork_changed' && errorCode !== 'session_fork_changed') {
      await controls?.invalidateFork(sessionId).catch(() => undefined);
    }
    if (code === 'session_state_unknown') sendUnknown(res);
    else sendError(res, ACTION_ERROR_STATUS[code] ?? 400, code, message);
    return true;
  };

  // Raw uploads must be parsed before the JSON body middleware.
  router.post(
    '/attachments',
    express.raw({ type: () => true, limit: '20mb' }),
    asyncRoute(async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!body.length) return sendError(res, 400, 'body_empty', '空的请求体');
      if (body.length > 20 * 1024 * 1024) {
        return sendError(res, 413, 'upload_too_large', '单次上传不能超过 20MB');
      }
      const name = typeof req.query.name === 'string' ? path.basename(req.query.name) : undefined;
      const result = await saveAttachmentBufferAsync(body, name);
      if (!result.image) {
        return sendError(res, 400, result.code ?? 'upload_failed', result.error ?? '上传失败');
      }
      res.json({ image: result.image });
    }),
  );

  router.use(express.json({ limit: '2mb' }));

  router.get('/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'hermit',
      version: deps.runtime.version,
      buildId: deps.runtime.buildId,
      ...(deps.runtime.runtimeBuildKey ? { runtimeBuildKey: deps.runtime.runtimeBuildKey } : {}),
      ...(deps.runtime.runtimeBuiltAt ? { runtimeBuiltAt: deps.runtime.runtimeBuiltAt } : {}),
      ...(deps.runtime.runtimePlatform ? { runtimePlatform: deps.runtime.runtimePlatform } : {}),
      ...(deps.runtime.runtimeArch ? { runtimeArch: deps.runtime.runtimeArch } : {}),
      ...(deps.runtime.runtimeLauncher ? { runtimeLauncher: deps.runtime.runtimeLauncher } : {}),
      pid: deps.runtime.pid,
      pgid: deps.runtime.pgid,
      port: deps.runtime.port,
      host: deps.runtime.host,
      bootId: deps.runtime.bootId ?? BOOT_ID,
      startedAt: deps.runtime.startedAt,
      owner: deps.runtime.owner,
      logFile: deps.runtime.logFile,
      tokenRequired: true,
      // The desktop shell and install script read these before they stop the
      // server: a run cut in half leaves a transcript without its answer, and
      // a run waiting for its wake-up turn can be mid-compaction. The dev
      // supervisor drains on `drainableRuns` instead: that run owns no
      // background work, and its notification stays queued for the next
      // `--resume`.
      activeRuns: deps.runManager.openRunCount(),
      drainableRuns: deps.runManager.drainableRunCount(),
      activeTasks: deps.runManager.activeTaskCount(),
      // Implicit in-memory terminals, including views still inside their
      // reconnect grace window: closing the window is what stops them.
      activeTerminals: deps.activeTerminals?.() ?? 0,
      terminalDisabled: process.env.HERMIT_TERMINAL_DISABLED === '1',
      ...(protocolV2On() ? { protocolEpoch: PROTOCOL_EPOCH } : {}),
      serverTime: serverNow(),
      timeZone: SERVER_TIME_ZONE,
    });
  });

  /**
   * Explicit service stop, local owner only.
   *
   * Header-only on purpose: the global gate already admitted the request, but
   * a `?token=` URL or a paired device key must still be refused here, and the
   * refusal is audited. The busy check requires `{ confirm: true }`; an idle
   * server stops without it. The response is sent before shutdown starts.
   */
  router.post('/server/stop', (req, res) => {
    const address = clientAddress(req) ?? null;
    if (!isLocalOwnerHeaderRequest(req)) {
      audit('server.stop_rejected', { reason: 'not_local_owner', address });
      stopLog.logAlways('warn', 'server_stop_rejected', { reason: 'not_local_owner' });
      sendError(res, 403, 'local_owner_required', '只有运行 Hermit 的本机主人可以停止服务');
      return;
    }
    const counts = stopCounts();
    const busy = counts.activeRuns > 0 || counts.activeTasks > 0 || counts.activeTerminals > 0;
    const body = req.body as { confirm?: unknown; intent?: unknown } | undefined;
    const confirm = body?.confirm === true;
    // Only the whitelisted `switch` intent is meaningful; anything else is an
    // ordinary stop so an old or odd client can never invent a new reason.
    const intent = body?.intent === 'switch' ? ('switch' as const) : undefined;
    if (busy && !confirm) {
      audit('server.stop_rejected', { reason: 'busy', actor: 'local_owner', address, ...counts });
      stopLog.logAlways('warn', 'server_stop_rejected', { reason: 'busy', ...counts });
      sendError(res, 409, 'server_busy', '还有正在运行的任务，确认后才能停止服务', counts);
      return;
    }
    if (!deps.requestStop) {
      sendError(res, 503, 'internal_error', '当前服务不支持显式停止');
      return;
    }
    audit('server.stop_requested', {
      actor: 'local_owner',
      address,
      confirmed: confirm,
      ...(intent ? { intent } : {}),
      ...counts,
    });
    stopLog.logAlways('info', 'server_stop_requested', {
      reason: intent ?? 'api',
      ...counts,
      confirmed: confirm,
      ...(intent ? { intent } : {}),
    });
    const bootId = deps.runtime.bootId ?? BOOT_ID;
    res.json({ ok: true, stopping: true, pid: deps.runtime.pid, bootId });
    let fired = false;
    const fire = (): void => {
      if (fired) return;
      fired = true;
      deps.requestStop?.({ confirmed: confirm, ...(intent ? { intent } : {}), ...counts });
    };
    res.once('finish', fire);
    res.once('close', fire);
  });

  /**
   * Recent structured log lines, for "what happened in this run". The source
   * files are written by `logging/` and the desktop shell; the token gate
   * already authorized this request. `level` is a minimum severity, `limit`
   * is clamped server-side, and every other filter is ANDed.
   */
  router.get(
    '/diagnostics/logs',
    asyncRoute(async (req, res) => {
      const rawSource = singleQueryValue(req, 'source');
      if (rawSource === null || (rawSource !== undefined && !isServerLogSource(rawSource))) {
        return sendError(res, 400, 'request_malformed', 'source 必须是 server、client 或 desktop');
      }
      const source: ServerLogSource = rawSource ?? 'server';
      const rawLevel = singleQueryValue(req, 'level');
      if (rawLevel === null || (rawLevel !== undefined && !isServerLogLevel(rawLevel))) {
        return sendError(res, 400, 'request_malformed', 'level 必须是 debug、info、warn 或 error');
      }
      const idLike = (name: string, maxLength = 200): string | undefined | null => {
        const value = singleQueryValue(req, name);
        if (value === undefined || value === null) return value;
        if (value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) return null;
        return value;
      };
      const runId = idLike('runId');
      const id = idLike('id');
      const sessionId = idLike('sessionId');
      const connectionId = idLike('connectionId');
      const deviceId = idLike('deviceId');
      const clientId = idLike('clientId', 64);
      if (clientId && !/^[A-Za-z0-9_-]{1,64}$/.test(clientId)) {
        return sendError(res, 400, 'request_malformed', 'clientId 格式非法');
      }
      const msg = singleQueryValue(req, 'msg');
      if (msg === null || (msg !== undefined && !/^[a-z][a-z0-9_]{0,63}$/.test(msg))) {
        return sendError(res, 400, 'request_malformed', 'msg 必须是 snake_case 事件名');
      }
      const role = singleQueryValue(req, 'role');
      if (role === null || (role !== undefined && !/^[a-z][a-z0-9_]{0,31}$/.test(role))) {
        return sendError(res, 400, 'request_malformed', 'role 必须是角色名');
      }
      const generation = idLike('generation', 64);
      const rawCursor = singleQueryValue(req, 'cursor');
      let cursor: LogCursor | undefined;
      if (rawCursor !== undefined) {
        if (rawCursor === null) return sendError(res, 400, 'request_malformed', 'cursor 格式非法');
        const parsedCursor = parseLogCursor(rawCursor);
        if (!parsedCursor) return sendError(res, 400, 'request_malformed', 'cursor 格式非法');
        cursor = parsedCursor;
      }
      const isoTime = (name: string): string | undefined | null => {
        const value = singleQueryValue(req, name);
        if (value === undefined || value === null) return value;
        return parseIsoQueryTime(value);
      };
      const since = isoTime('since');
      const until = isoTime('until');
      if (
        runId === null ||
        id === null ||
        sessionId === null ||
        connectionId === null ||
        deviceId === null ||
        clientId === null ||
        generation === null ||
        since === null ||
        until === null
      ) {
        return sendError(res, 400, 'request_malformed', '日志查询参数格式非法');
      }
      const limit = normalizeLogLimit(req.query.limit);
      const result = await readLogsWithMeta({
        source,
        limit,
        runId,
        id,
        sessionId,
        connectionId,
        clientId,
        deviceId,
        msg,
        since,
        until,
        level: rawLevel,
        role,
        generation,
        cursor,
      });
      const payload: ServerLogsResponse = {
        entries: result.entries,
        limit,
        source,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };
      res.json(payload);
    }),
  );

  /**
   * Redacted diagnostics archive for a bug report. Owner-only (this machine +
   * owner token): paired devices and remote browsers can read lines through
   * `/diagnostics/logs` but cannot pull a bundle off the machine. The body is
   * gzip NDJSON written as a stream: a manifest line followed by entries
   * merged by timestamp across sources and rotation generations.
   */
  router.get('/diagnostics/export', (req, res) => {
    if (!isOwnerRequest(req)) {
      return sendError(res, 403, 'local_only', '只能在本机导出诊断日志');
    }
    const rawSources = singleQueryValue(req, 'sources');
    const sourceError = 'sources 必须是 server、client、desktop 的逗号分隔列表';
    if (rawSources === null) return sendError(res, 400, 'request_malformed', sourceError);
    let selectedSources: ServerLogSource[] = [...SERVER_LOG_SOURCES];
    if (rawSources !== undefined) {
      const parts = rawSources.split(',').map((value) => value.trim());
      if (parts.some((value) => !isServerLogSource(value))) {
        return sendError(res, 400, 'request_malformed', sourceError);
      }
      selectedSources = [...new Set(parts as ServerLogSource[])];
    }
    const timeParam = (name: string): { ok: true; value?: string } | { ok: false } => {
      const raw = singleQueryValue(req, name);
      if (raw === undefined) return { ok: true };
      if (raw === null) return { ok: false };
      const parsed = parseIsoQueryTime(raw);
      return parsed === null ? { ok: false } : { ok: true, value: parsed };
    };
    const sinceParam = timeParam('since');
    const untilParam = timeParam('until');
    if (!sinceParam.ok || !untilParam.ok) {
      return sendError(res, 400, 'request_malformed', 'since/until 必须是 ISO 8601 时间');
    }

    const generatedAt = new Date().toISOString();
    const stamp = generatedAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const status = getLogLevelStatus();
    const owner =
      deps.runtime.owner ||
      (process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli');
    const gzip = createGzip();
    const abort = new AbortController();
    let started = false;

    const onReqAborted = (): void => {
      if (!res.writableEnded) abort.abort();
    };
    const cleanup = (): void => {
      res.off('close', onClose);
      res.off('finish', cleanup);
      req.off('aborted', onReqAborted);
    };
    const onClose = (): void => {
      cleanup();
      if (res.writableEnded) return;
      abort.abort();
      if (!gzip.destroyed) gzip.destroy();
    };
    res.once('close', onClose);
    res.on('finish', cleanup);
    req.on('aborted', onReqAborted);
    gzip.on('error', () => {
      if (!abort.signal.aborted) abort.abort();
      if (!res.destroyed) res.destroy();
    });

    const writeChunk = (chunk: string): Promise<void> => {
      if (abort.signal.aborted || gzip.destroyed) {
        return Promise.reject(new Error('diagnostics export aborted'));
      }
      if (!started) {
        started = true;
        res.status(200);
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="hermit-diagnostics-${stamp}.jsonl.gz"`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        gzip.pipe(res);
      }
      return new Promise<void>((resolve, reject) => {
        const settle = (error?: Error): void => {
          gzip.off('drain', onDrain);
          gzip.off('error', onError);
          abort.signal.removeEventListener('abort', onAbort);
          if (error) reject(error);
          else resolve();
        };
        const onDrain = (): void => settle();
        const onAbort = (): void => settle(new Error('diagnostics export aborted'));
        const onError = (error: Error): void => settle(error);
        abort.signal.addEventListener('abort', onAbort, { once: true });
        gzip.once('error', onError);
        if (gzip.write(chunk, 'utf8')) {
          settle();
          return;
        }
        gzip.once('drain', onDrain);
      });
    };

    void (async () => {
      const startedAt = Date.now();
      try {
        const manifest = await runDiagnosticsExport({
          sources: selectedSources,
          since: sinceParam.value,
          until: untilParam.value,
          files: { server: SERVER_LOG_FILE, client: CLIENT_LOG_FILE, desktop: DESKTOP_LOG_FILE },
          ...(deps.supervised ? { serverRoleLogDir: LOGS_DIR } : {}),
          generatedAt,
          signal: abort.signal,
          instance: {
            port: deps.runtime.port ?? PORT,
            pid: deps.runtime.pid ?? process.pid,
            owner,
            buildId: deps.runtime.buildId ?? '',
            bootId: BOOT_ID,
            ...(typeof deps.runtime.version === 'string' && deps.runtime.version
              ? { appVersion: deps.runtime.version }
              : {}),
            stateDir: STATE_DIR,
          },
          logLevel: { base: status.base, override: status.override },
          write: writeChunk,
        });
        if (abort.signal.aborted || res.destroyed) {
          cleanup();
          return;
        }
        gzip.end();
        diagnosticsLog.info('diagnostics_export', {
          sources: selectedSources,
          ...(sinceParam.value !== undefined ? { since: sinceParam.value } : {}),
          ...(untilParam.value !== undefined ? { until: untilParam.value } : {}),
          entries: {
            server: manifest.sources.server.entries,
            client: manifest.sources.client.entries,
            desktop: manifest.sources.desktop.entries,
          },
          truncated: SERVER_LOG_SOURCES.filter((source) => manifest.sources[source].truncated),
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        cleanup();
        if (!started && !res.headersSent && !res.destroyed) {
          gzip.unpipe(res);
          gzip.destroy();
          sendError(res, 500, 'export_failed', error instanceof Error ? error.message : 'export failed');
          return;
        }
        if (!gzip.destroyed) gzip.destroy();
        if (!res.destroyed) res.destroy();
      }
    })();
  });

  /**
   * Renderer events (uncaught errors, console warnings/errors, socket
   * lifecycle). Validated against the fixed event table, filtered by the
   * `client` module level, rate-limited per device, and stored in
   * `client.jsonl`. A malformed envelope is a 400; individual bad events are
   * dropped and counted.
   */
  router.post('/diagnostics/client-log', async (req, res) => {
    const identity = identityOf(req);
    const deviceId = identity?.deviceId ?? 'legacy';
    const parsed = validateClientLogRequest(req.body);
    if (!parsed.ok) {
      const rawClient =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>).client
          : undefined;
      const clientId =
        rawClient && typeof rawClient === 'object' && !Array.isArray(rawClient)
          ? (rawClient as Record<string, unknown>).clientId
          : undefined;
      auditClientLog(deviceId, typeof clientId === 'string' ? clientId.slice(0, 64) : undefined, 'malformed');
      await clientLogAudit.flush();
      return sendError(res, 400, 'request_malformed', parsed.error);
    }
    const { client, events } = parsed.request;
    const floor = logLevelController.effective('client');
    const floorRank = LOG_LEVELS.indexOf(floor);
    let accepted = 0;
    let dropped = 0;
    let rateLimited = 0;
    for (const raw of events) {
      const event = validateClientLogEvent(raw);
      if (!event) {
        dropped += 1;
        continue;
      }
      if (LOG_LEVELS.indexOf(event.level) < floorRank) {
        dropped += 1;
        continue;
      }
      if (!clientLogLimiter.consume(deviceId)) {
        dropped += 1;
        rateLimited += 1;
        continue;
      }
      clientLogWriter.write(deviceId, client, event);
      accepted += 1;
    }
    if (rateLimited > 0) auditClientLog(deviceId, client.clientId, 'rate_limited', { dropped: rateLimited });
    await clientLogWriter.flush();
    await clientLogAudit.flush();
    const payload: ClientLogResponse = { accepted, dropped };
    res.status(202).json(payload);
  });

  router.get(
    '/diagnostics/status',
    asyncRoute(async (req, res) => {
      res.json(await diagnosticsStatus(req));
    }),
  );

  router.post(
    '/diagnostics/log-level',
    asyncRoute(async (req, res) => {
      if (!isOwnerRequest(req)) {
        return sendError(res, 403, 'local_only', '只能在本机修改日志级别');
      }
      const parsed = parseSetLogLevelRequest(req.body);
      if (!parsed.ok) return sendError(res, 400, 'request_malformed', parsed.error);
      if (parsed.request.mode === 'base') {
        clearLogLevelOverride();
      } else {
        const modules =
          parsed.request.modules ?? (parsed.request.default === undefined ? { ...DEFAULT_DIAGNOSTIC_MODULES } : {});
        setLogLevelOverride({
          ...(parsed.request.default !== undefined ? { default: parsed.request.default } : {}),
          modules,
          ...(parsed.request.ttlSeconds !== undefined ? { ttlSeconds: parsed.request.ttlSeconds } : {}),
        });
      }
      res.json(await diagnosticsStatus(req));
    }),
  );

  if (deps.perfSnapshot) {
    router.get('/diagnostics/perf', (_req, res) => {
      res.json(deps.perfSnapshot!());
    });
  }

  /**
   * The token gate runs before any key exists. It needs one bit — whether this
   * browser is on the owner's machine — so opening the advertised LAN/tailnet
   * address locally does not get steered into pairing. Source and Origin were
   * already checked by the /api middleware; the answer is not a credential.
   */
  router.get('/local', (req, res) => {
    // `port` is the listener the browser should use for the local token gate:
    // a public entry hides the real port behind 443, so the client cannot
    // derive `http://localhost:<port>` from `location`.
    res.json({ local: isLocalRequest(req), publicMode: publicMode(), port: PORT });
  });

  router.get(
    '/meta',
    asyncRoute(async (_req, res) => {
      let agentSdkVersion: string | undefined;
      try {
        const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as {
          dependencies?: Record<string, string>;
        };
        agentSdkVersion = pkg.dependencies?.['@anthropic-ai/claude-agent-sdk'];
      } catch {
        /* version is informational only */
      }
      res.json({
        tokenRequired: true,
        home: HOME,
        projectsDir: CLAUDE_PROJECTS_DIR,
        version: deps.runtime.version,
        buildId: deps.runtime.buildId,
        port: deps.runtime.port,
        ...(agentSdkVersion ? { agentSdkVersion } : {}),
        ...(protocolV2On() ? { protocolEpoch: PROTOCOL_EPOCH } : {}),
        capabilities: [...serverAdvertisedCapabilities(protocolEpoch())],
        serverTime: serverNow(),
        timeZone: SERVER_TIME_ZONE,
      });
    }),
  );

  /** How another device can reach this server; the QR code is built client-side. */
  router.get('/remote', async (req, res) => {
    try {
      // `refresh=1` is the owner's retry after changing Tailscale or serve
      // configuration; the probe cache would otherwise answer for a minute.
      const force = String(req.query.refresh) === '1';
      res.json(
        deps.remoteStatus
          ? await deps.remoteStatus(deps.runtime.owner, deps.runtime.port, force)
          : await remoteStatus(deps.runtime.owner, deps.runtime.port, force),
      );
    } catch (error) {
      // Express 4 does not catch rejected handlers; the settings tab must get
      // a readable failure instead of a dropped socket.
      sendError(
        res,
        500,
        'remote_probe_failed',
        error instanceof Error ? error.message : '无法探测远程入口',
        error instanceof Error ? { detail: error.message } : undefined,
      );
    }
  });

  /**
   * Local only. A remote client that already holds the token must not be able
   * to lock the owner out, and a rotation only means anything when the owner
   * performs it — from the machine that can also read the new token file.
   */
  router.post('/token/rotate', async (req, res) => {
    // A duplicate click from another local tab still holds the token the first
    // rotation retired; it is not the owner key any more, but returning the
    // current token is the whole point of the idempotent path.
    if (!isOwnerRequest(req) && !isRetiredOwnerRequest(req)) {
      return sendError(res, 403, 'local_only', '只能在运行 Hermit 的这台机器上轮换本机令牌');
    }
    try {
      const rotated = await deps.rotateAccessToken(tokenFromRequest(req));
      res.json({ ok: true, ...rotated });
    } catch (error) {
      sendError(
        res,
        400,
        error instanceof CodedError ? error.code : 'internal_error',
        error instanceof Error ? error.message : '轮换本机令牌失败',
      );
    }
  });

  /**
   * Minting a key must never be something a remote key can do — otherwise one
   * stolen key could mint itself a successor that survives revocation.
   */
  router.post(
    '/devices/pair-code',
    asyncRoute(async (req, res) => {
      if (!isOwnerRequest(req)) {
        return sendError(res, 403, 'local_only', '只能在运行 Hermit 的这台机器上配对设备');
      }
      // Ask the public-entry probe right now: turning Funnel on or off is
      // exactly the change that decides whether this code needs a secret, and
      // a minute-old cache would show the wrong panel. A failed probe keeps
      // the gate closed (`markProbeFailed`), never opens it.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          deps.refreshPublicMode(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('公网入口探测超时')), 3_000);
            timer.unref?.();
          }),
        ]);
      } catch {
        markProbeFailed();
      } finally {
        if (timer) clearTimeout(timer);
      }
      const code = createPairingCode();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ...code, secretRequired: pairingRequiresSecret() });
    }),
  );

  /**
   * 收起配对面板就是取消这次配对：作废屏幕上那个码，而不是让它继续有效到
   * 五分钟过期。只有主人能做，与生成配对码同一套权限。
   */
  router.delete('/devices/pair-code', (req, res) => {
    if (!isOwnerRequest(req)) {
      return sendError(res, 403, 'local_only', '只能在运行 Hermit 的这台机器上取消配对码');
    }
    clearPairingCode();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  // Express 4 does not catch a rejected async handler: an error here would
  // become an unhandled rejection and take the server down, so each one owns
  // its failure.
  router.get('/devices', async (req, res) => {
    if (!isOwnerRequest(req)) {
      return sendError(res, 403, 'local_only', '只能在运行 Hermit 的这台机器上查看设备');
    }
    // Read first, then ask whether the read failed: the owner key never touches
    // devices.json during authentication, so the flag is only current after
    // this call. A transient failure is not an empty table — answering [] would
    // tell the owner every paired key is gone.
    const stored = await listDevices();
    if (devicesUnavailable()) {
      return sendError(res, 503, 'devices_unavailable', '设备列表暂时无法加载，请稍后重试');
    }
    try {
      const online = onlineDevices();
      const visible = visibleDevices();
      // Cached for a minute: this is how a source address becomes a real name.
      const peers = (await probeTailscale()).peers;
      res.json({
        devices: stored.map((device) => deviceView(device, online, visible, peers)),
      });
    } catch (error) {
      console.error('[api] 读取设备列表失败', error);
      sendError(res, 500, 'devices_load_failed', '加载设备列表失败');
    }
  });

  /**
   * A paired device may read its own row, and only its own: the settings page
   * on a phone says "这台设备" instead of showing an empty list it is not
   * allowed to see.
   */
  router.get('/devices/self', async (req, res) => {
    const identity = await authenticate(req);
    if (!identity) return sendError(res, 401, 'unauthorized', 'unauthorized');
    if (identity.legacy) return res.json({ device: null });
    // No 503 here: an unreadable device table makes `authenticate()` answer
    // null, and the /api gate has already turned that into 503 before this
    // route runs. A null identity here means a genuinely unknown key.
    const device = await deviceById(identity.deviceId);
    if (!device) return res.json({ device: null });
    try {
      const peers = (await probeTailscale()).peers;
      res.json({ device: deviceView(device, onlineDevices(), visibleDevices(), peers) });
    } catch (error) {
      console.error('[api] 读取设备信息失败', error);
      sendError(res, 500, 'device_info_load_failed', '加载设备信息失败');
    }
  });

  router.patch('/devices/:id', async (req, res) => {
    if (!isOwnerRequest(req)) {
      return sendError(res, 403, 'local_only', '只能在运行 Hermit 的这台机器上修改设备');
    }
    const label = (req.body ?? {}).label;
    if (typeof label !== 'string' || !sanitizeLabel(label)) {
      return sendError(res, 400, 'device_name_required', '设备名不能为空');
    }
    try {
      const device = await renameDevice(req.params.id, label);
      if (!device) return sendError(res, 404, 'device_missing', '设备不存在');
      try {
        // Same shape as the list: the record's `hash` is the credential verifier
        // and has no business leaving the server, even to the owner's browser.
        const peers = (await probeTailscale()).peers;
        res.json({ device: deviceView(device, onlineDevices(), visibleDevices(), peers) });
      } catch (error) {
        // The rename already landed; only the tailnet lookup failed, so say so
        // rather than reporting the whole request as failed.
        console.error('[api] 重命名后读取 tailnet 信息失败', error);
        res.json({ device: deviceView(device, onlineDevices(), visibleDevices(), []) });
      }
    } catch (error) {
      // Writing `devices.json` failed (read-only or full state dir). Without
      // this, the rejection would be unhandled and kill the process.
      console.error('[api] 重命名设备失败', error);
      if (!res.headersSent) sendError(res, 500, 'device_rename_failed', '重命名设备失败');
    }
  });

  router.delete(
    '/devices/:id',
    asyncRoute(async (req, res) => {
      // A paired device can remove its own row (the phone's "退出" action) but
      // not another device's; that remains the owner's job.
      if (!(await mayRevokeDevice(req, req.params.id))) {
        return sendError(
          res,
          403,
          'pairing_revoke_forbidden',
          '只能解除自己的配对，或在运行 Hermit 的这台机器上管理设备',
        );
      }
      if (req.params.id === LEGACY_DEVICE_ID) {
        return sendError(res, 400, 'local_token_not_revocable', '本机令牌不能撤销，只能轮换');
      }
      try {
        const result = await deps.revokeDevice(req.params.id);
        if (!result) return sendError(res, 404, 'device_missing', '设备不存在');
        res.json({ ok: true, ...result });
      } catch (error) {
        // The write failed, so nothing was revoked: the record is still on disk
        // and the device's sockets are still open. Reporting success here would
        // make the key come back after a restart.
        console.error('[api] 撤销设备失败', error);
        sendError(res, 500, 'device_revoke_failed', '解除配对失败，请检查状态目录是否可写');
      }
    }),
  );

  /**
   * The only route that works before a key exists. The code is the whole
   * credential: short-lived, single use, one live code at a time, rate limited
   * per source and killed after ten wrong guesses. Failures are reported the
   * same way whatever went wrong.
   */
  // Saving the device record is asynchronous now, so a single-flight latch
  // owns the gap between verifying the code and consuming it. A second request
  // during that window gets the same generic invalid answer; a failed save
  // releases the latch so the same code can be retried.
  let pairingInFlight = false;
  router.post(
    '/pair',
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const body = (req.body ?? {}) as { code?: unknown; secret?: unknown };
      const requireSecret = pairingRequiresSecret();
      // Public entry: a six-digit code alone would let anyone burn the owner's
      // code with ten guesses. Say so explicitly instead of the generic invalid
      // answer, so the phone can tell the user to scan the QR code again.
      if (requireSecret && (typeof body.secret !== 'string' || !body.secret)) {
        noteSecretFailure(clientAddress(req), 'missing');
        return sendError(
          res,
          400,
          'pair_secret_required',
          '公网入口开启期间请用电脑上的二维码重新配对；6 位码不能单独使用',
        );
      }
      if (pairingInFlight) {
        return sendError(res, 400, 'pair_code_invalid', '配对码无效或已过期');
      }
      pairingInFlight = true;
      try {
        // Check without spending the code: if saving the device fails, the
        // phone can retry the same code instead of asking the owner for a new
        // one.
        const result = verifyPairingCode(body.code, clientAddress(req), {
          consume: false,
          secret: body.secret,
          requireSecret,
        });
        if (!result.ok) {
          // Same status and wording whatever went wrong: throttling, expiry, a
          // used code and a wrong guess must not be distinguishable here.
          return sendError(res, 400, 'pair_code_invalid', '配对码无效或已过期');
        }
        // Only after the code proves itself: an unauthenticated caller must not
        // be able to read the device count off the status code. The code is not
        // spent here, so the owner can free a slot and the same code still
        // works.
        if (await deviceLimitReached()) {
          return sendError(res, 409, 'device_limit', '设备数量已达上限，请先在电脑上解除不用的设备');
        }
        const userAgent = req.headers['user-agent'];
        let created: Awaited<ReturnType<typeof addDevice>>;
        try {
          created = await addDevice(labelFromUserAgent(userAgent), {
            address: clientAddress(req),
            userAgent: userAgent ?? null,
            local: isLocalRequest(req),
          });
        } catch (error) {
          // The code is still valid — it is only spent below, after the save.
          // Say the save failed rather than "bad code", so the phone retries
          // the same code instead of asking the owner for a new one.
          console.error('[api] 保存配对设备失败', error);
          return sendError(res, 503, 'device_save_failed', '保存设备失败，请稍后重试');
        }
        if (!created) {
          return sendError(res, 409, 'device_limit', '设备数量已达上限，请先在电脑上解除不用的设备');
        }
        consumePairingCode();
        res.json({
          token: created.token,
          device: { id: created.device.id, label: created.device.label },
        });
      } finally {
        pairingInFlight = false;
      }
    }),
  );

  router.get(
    '/preferences',
    asyncRoute(async (_req, res) => {
      // Pure read: recovery detection/repair runs at startup, on the config
      // file watcher and before writes. Keeping this path lock-free avoids
      // contention and read-side file writes.
      res.json(getPreferences());
    }),
  );

  router.post(
    '/config/recovery',
    asyncRoute(async (req, res) => {
      const body = req.body ?? {};
      const action = body.action;
      const externalHash = typeof body.externalHash === 'string' ? body.externalHash : '';
      if (action !== 'restore' && action !== 'adopt' && action !== 'reset') {
        return sendError(res, 400, 'request_malformed', '恢复操作无效');
      }
      if (!externalHash) return sendError(res, 400, 'request_malformed', 'externalHash 必填');
      const preferences = await applyConfigRecovery(action, externalHash);
      deps.broadcast({ type: 'preferences_changed', preferences });
      deps.notifySessionsChanged([], { reparse: false });
      res.json(preferences);
    }),
  );

  router.patch(
    '/preferences',
    asyncRoute(async (req, res) => {
      const patch: PreferencesPatch = {};
      if ('defaultModel' in (req.body ?? {})) {
        const value = req.body.defaultModel;
        if (value !== null && typeof value !== 'string') {
          return sendError(res, 400, 'request_malformed', 'defaultModel 必须是字符串或 null');
        }
        patch.defaultModel = value;
      }
      if ('lastModel' in (req.body ?? {})) {
        const value = req.body.lastModel;
        if (value !== null && typeof value !== 'string') {
          return sendError(res, 400, 'request_malformed', 'lastModel 必须是字符串或 null');
        }
        patch.lastModel = value;
      }
      if ('lastBackend' in (req.body ?? {})) {
        const value = req.body.lastBackend;
        if (typeof value !== 'string' || !(AGENT_BACKENDS as readonly string[]).includes(value)) {
          return sendError(res, 400, 'request_malformed', 'lastBackend 不是有效的运行时');
        }
        patch.lastBackend = value as AgentBackend;
      }
      if ('lastSelection' in (req.body ?? {})) {
        const value = req.body.lastSelection;
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return sendError(res, 400, 'request_malformed', 'lastSelection 必须是对象');
        }
        const record = value as Record<string, unknown>;
        const selection: Partial<Record<AgentBackend, BackendSelection>> = {};
        for (const backend of AGENT_BACKENDS) {
          if (!Object.hasOwn(record, backend)) continue;
          const entry = record[backend];
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return sendError(res, 400, 'request_malformed', `lastSelection.${backend} 必须是对象`);
          }
          const item = entry as Record<string, unknown>;
          if ('model' in item && item.model !== null && typeof item.model !== 'string') {
            return sendError(res, 400, 'request_malformed', `lastSelection.${backend}.model 必须是字符串或 null`);
          }
          if ('effort' in item && item.effort !== null && !isEffortLevel(item.effort)) {
            return sendError(res, 400, 'effort_level_unknown', `lastSelection.${backend}.effort 不是有效的推理等级`);
          }
          if ('fastMode' in item && item.fastMode !== null && typeof item.fastMode !== 'boolean') {
            return sendError(res, 400, 'fast_mode_invalid', `lastSelection.${backend}.fastMode 必须是布尔值或 null`);
          }
          if ('ultracode' in item && item.ultracode !== null && typeof item.ultracode !== 'boolean') {
            return sendError(res, 400, 'ultracode_invalid', `lastSelection.${backend}.ultracode 必须是布尔值或 null`);
          }
          const parsed: BackendSelection = {};
          if ('model' in item) parsed.model = item.model as string | null;
          if ('effort' in item) parsed.effort = item.effort as string | null;
          if ('fastMode' in item) parsed.fastMode = item.fastMode as boolean | null;
          if ('ultracode' in item) parsed.ultracode = item.ultracode as boolean | null;
          selection[backend] = parsed;
        }
        patch.lastSelection = normalizeLastSelection(selection);
      }
      if ('pinnedBackends' in (req.body ?? {})) {
        const value = req.body.pinnedBackends;
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
          return sendError(res, 400, 'request_malformed', 'pinnedBackends 必须是运行时数组');
        }
        patch.pinnedBackends = normalizePinnedBackends(value);
      }
      // The mode a new session starts in.
      if ('lastPermissionMode' in (req.body ?? {})) {
        const value = req.body.lastPermissionMode;
        if (value !== null && !isPermissionMode(value)) {
          return sendError(res, 400, 'permission_mode_unknown', 'lastPermissionMode 不是有效的权限模式');
        }
        patch.lastPermissionMode = value;
      }
      if ('lastEffort' in (req.body ?? {})) {
        const value = req.body.lastEffort;
        if (value !== null && !isKnownEffortLevel(value)) {
          return sendError(res, 400, 'effort_level_unknown', 'lastEffort 不是有效的推理等级');
        }
        patch.lastEffort = value;
      }
      if ('appearance' in (req.body ?? {})) {
        if (req.body.appearance !== null && typeof req.body.appearance !== 'object') {
          return sendError(res, 400, 'request_malformed', 'appearance 必须是对象');
        }
        patch.appearance = normalizeAppearance(req.body.appearance);
      }
      if ('display' in (req.body ?? {})) {
        if (req.body.display !== null && typeof req.body.display !== 'object') {
          return sendError(res, 400, 'request_malformed', 'display 必须是对象');
        }
        patch.display = normalizeDisplay(req.body.display);
      }
      if ('notifications' in (req.body ?? {})) {
        if (req.body.notifications !== null && typeof req.body.notifications !== 'object') {
          return sendError(res, 400, 'request_malformed', 'notifications 必须是对象');
        }
        patch.notifications = normalizeNotifications(req.body.notifications);
      }
      if ('shortcuts' in (req.body ?? {})) {
        if (req.body.shortcuts !== null && typeof req.body.shortcuts !== 'object') {
          return sendError(res, 400, 'request_malformed', 'shortcuts 必须是对象');
        }
        patch.shortcuts = normalizeShortcuts(req.body.shortcuts);
      }
      if ('shortcutsPatch' in (req.body ?? {})) {
        // One request, one meaning: a whole-table write next to an explicit
        // patch would depend on server merge order for its result.
        if ('shortcuts' in (req.body ?? {})) {
          return sendError(res, 400, 'request_malformed', 'shortcuts 与 shortcutsPatch 不能在同一次请求中提交');
        }
        const parsed = parseShortcutPatch(req.body.shortcutsPatch);
        if ('error' in parsed) {
          return sendError(res, 400, 'request_malformed', parsed.error);
        }
        patch.shortcutsPatch = parsed.patch;
      }
      if ('primaryNumberShortcutTarget' in (req.body ?? {})) {
        const value = req.body.primaryNumberShortcutTarget;
        if (value !== 'chats' && value !== 'tabs') {
          return sendError(res, 400, 'request_malformed', 'primaryNumberShortcutTarget 必须是 chats 或 tabs');
        }
        patch.primaryNumberShortcutTarget = value;
      }
      if ('projectOrder' in (req.body ?? {})) {
        const value = req.body.projectOrder;
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
          return sendError(res, 400, 'request_malformed', 'projectOrder 必须是字符串数组');
        }
        patch.projectOrder = value;
      }
      if ('pinnedOrder' in (req.body ?? {})) {
        // One write path: the pin route cleanup and `reorder-pinned` command.
        return sendError(res, 400, 'request_malformed', 'pinnedOrder 只能通过置顶或排序命令修改');
      }
      if (
        'sessionSortMode' in (req.body ?? {}) ||
        'projectSessionOrder' in (req.body ?? {}) ||
        'sidebarSections' in (req.body ?? {}) ||
        'sidebarBlockOrder' in (req.body ?? {}) ||
        'sidebarNavOrder' in (req.body ?? {}) ||
        'sidebarNavHidden' in (req.body ?? {})
      ) {
        return sendError(res, 400, 'request_malformed', '侧栏排序与分区只能通过 /api/preferences/sidebar 修改');
      }
      if ('projectVisibility' in (req.body ?? {})) {
        const value = req.body.projectVisibility;
        if (value !== 'manual' && value !== 'all') {
          return sendError(res, 400, 'request_malformed', 'projectVisibility 必须是 manual 或 all');
        }
        patch.projectVisibility = value;
      }
      if ('hiddenProjects' in (req.body ?? {})) {
        // Removing a project must unmerge the sources pointing at it in the
        // same locked write (DELETE /api/projects/:id). A raw tombstone write
        // could hide a merge target or source and leave the group split across
        // the merge index and the visibility set.
        return sendError(res, 400, 'request_malformed', 'hiddenProjects 只能通过移除或添加项目修改');
      }
      const parsedDefaults = parseDefaultsBody(req.body);
      if (parsedDefaults && 'error' in parsedDefaults) {
        return sendError(res, 400, 'request_malformed', parsedDefaults.error);
      }
      const defaultsPatch = parsedDefaults && 'patch' in parsedDefaults ? parsedDefaults.patch : undefined;
      let saved: Preferences;
      try {
        saved = defaultsPatch ? await prompts.updateDefaults(defaultsPatch) : getPreferences();
        if (Object.keys(patch).length > 0) saved = await savePreferences(patch);
      } catch (error) {
        if (error instanceof PromptStoreError) return sendError(res, 409, error.code, error.message);
        throw error;
      }
      // The project list is derived from preferences; a client must refetch it
      // when the visibility or the tombstones change, not wait for a transcript.
      if (patch.projectVisibility !== undefined || patch.hiddenProjects !== undefined) {
        deps.notifySessionsChanged([], { reparse: false });
      }
      deps.broadcast({ type: 'preferences_changed', preferences: saved });
      res.json(saved);
    }),
  );

  /* --------------------------- system prompts ----------------------------- */

  const promptError = (res: Response, error: unknown): boolean => {
    if (!(error instanceof PromptStoreError)) return false;
    sendError(res, 409, error.code, error.message);
    return true;
  };
  const broadcastPrompts = () => {
    deps.broadcast({ type: 'system_prompts_update', prompts: prompts.list().prompts });
  };

  router.get('/system-prompts', (req, res) => {
    // 库条目是共享的，内置项按后端给：Claude 有 `claude_code` / `none`，
    // Codex 只有「运行时默认」。未知值由 store 退回 Claude Code。
    const wanted = req.query.backend;
    const backend = (typeof wanted === 'string' && wanted ? wanted : 'claude-code') as AgentBackend;
    res.json(prompts.list(backend));
  });

  router.get('/system-prompts/:id', (req, res) => {
    try {
      res.json(prompts.get(req.params.id));
    } catch (error) {
      if (!promptError(res, error)) throw error;
    }
  });

  router.post(
    '/system-prompts',
    asyncRoute(async (req, res) => {
      const body = req.body ?? {};
      if (typeof body.name !== 'string' || typeof body.text !== 'string') {
        return sendError(res, 400, 'request_malformed', 'name 与 text 必填');
      }
      try {
        const created = await prompts.create({ name: body.name, text: body.text });
        broadcastPrompts();
        res.status(201).json(created);
      } catch (error) {
        if (!promptError(res, error)) throw error;
      }
    }),
  );

  router.patch(
    '/system-prompts/:id',
    asyncRoute(async (req, res) => {
      const body = req.body ?? {};
      if (body.name !== undefined && typeof body.name !== 'string') {
        return sendError(res, 400, 'request_malformed', 'name 必须是字符串');
      }
      if (body.text !== undefined && typeof body.text !== 'string') {
        return sendError(res, 400, 'request_malformed', 'text 必须是字符串');
      }
      try {
        const updated = await prompts.update(req.params.id, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.text !== undefined ? { text: body.text } : {}),
        });
        broadcastPrompts();
        res.json(updated);
      } catch (error) {
        if (!promptError(res, error)) throw error;
      }
    }),
  );

  router.delete(
    '/system-prompts/:id',
    asyncRoute(async (req, res) => {
      try {
        await prompts.delete(req.params.id);
        broadcastPrompts();
        res.json({ ok: true });
      } catch (error) {
        if (!promptError(res, error)) throw error;
      }
    }),
  );

  const sendSidebarError = (res: Response, code: SidebarCommandError) => {
    const status =
      code === 'section_missing' ? 404 : code === 'section_duplicate' || code === 'section_order_invalid' ? 409 : 400;
    const message =
      code === 'section_missing'
        ? '分区不存在，可能已在其他设备删除'
        : code === 'section_limit'
          ? '分区数量已达上限'
          : code === 'section_duplicate'
            ? '已有同名分区'
            : code === 'section_name_required'
              ? '分区名称不能为空'
              : code === 'section_order_invalid'
                ? '分区顺序已变化，请刷新后重试'
                : code === 'sidebar_limit'
                  ? '侧栏排序数据已达上限'
                  : '侧栏排序请求无效';
    return sendError(res, status, code, message);
  };

  router.post(
    '/preferences/sidebar',
    asyncRoute(async (req, res) => {
      const command = req.body?.command as SidebarCommand | undefined;
      if (!command || typeof command !== 'object' || typeof command.type !== 'string') {
        return sendError(res, 400, 'request_malformed', '侧栏排序请求无效');
      }

      const moves = command.type === 'move-session-to-section' || command.type === 'move-session-to-project';
      const createsWithSession = command.type === 'create-section' && command.sessionId !== undefined;
      if (moves || createsWithSession) {
        await assertConfigWritable();
        const sessionId = 'sessionId' in command && typeof command.sessionId === 'string' ? command.sessionId : '';
        if (!sessionId) return sendError(res, 400, 'request_malformed', '侧栏排序请求无效');
        const session = await mergedSessionAsync(sessionId, req, res);
        if (!session) return sendError(res, 404, 'session_missing', 'session not found');
        if (getSessionState(sessionId).archivedAt) {
          return sendError(res, 409, 'session_archived', '归档会话不能移入分区');
        }
        if (command.type === 'move-session-to-section') {
          if (typeof command.sectionId !== 'string') {
            return sendError(res, 400, 'request_malformed', '侧栏排序请求无效');
          }
          const target = getPreferences().sidebarSections?.find((item) => item.id === command.sectionId);
          if (!target) return sendSidebarError(res, 'section_missing');
        }
      }

      // Pinned membership lives in session state; the rank array only holds
      // the subset that has been manually ordered. Hand the config layer the
      // ids that are actually pinned so it can insert newly pinned rows
      // without trusting the client's membership claim.
      const pinnedIds =
        command.type === 'reorder-pinned'
          ? (() => {
              // One state snapshot: `getSessionState` re-reads state.json, and
              // the submitted array is only capped inside the command layer.
              const states = allSessionStates();
              return (Array.isArray(command.order) ? command.order : [])
                .slice(0, SIDEBAR_LIMITS.projectSessions)
                .filter((id): id is string => typeof id === 'string' && Boolean(states[id]?.pinnedAt));
            })()
          : undefined;

      const result = await applySidebarCommand(command, { pinnedIds });
      if (!result.ok) return sendSidebarError(res, result.error);
      deps.broadcast({ type: 'preferences_changed', preferences: result.preferences });
      res.json(result.preferences);
    }),
  );

  /* --------------------------- Claude settings --------------------------- */

  router.use(claudeSettingsRouter({ broadcast: deps.broadcast, knownProjects }));

  router.get('/backends', (_req, res) => {
    // Which runtimes this build can drive, and whether this machine has the CLI
    // for each. A new conversation picks one; an existing one keeps its own.
    res.json({ backends: listBackends() satisfies AgentBackendInfo[] });
  });

  router.get('/capabilities', async (req, res) => {
    const cwd = await registeredProjectPathAsync(req.query.cwd, knownProjects);
    if (!cwd) return sendError(res, 400, 'project_required', '请选择一个已添加的项目');
    // A model list belongs to the runtime that produced it; the picker asks for
    // the one its session runs on, and absent means Claude Code.
    const wanted = req.query.backend;
    const backend: AgentBackend = typeof wanted === 'string' && wanted ? (wanted as AgentBackend) : 'claude-code';
    if (!listBackends().some((info) => info.backend === backend)) {
      return sendError(res, 400, 'session_backend_unsupported', '未知的运行时');
    }
    let payload: Capabilities = { ...getCapabilities(cwd, backend), backend };
    const refreshRequested = req.query.refresh === '1';
    // A runtime whose inventory is a shared projection (Codex) answers skills
    // from that store, not from the model cache. The first fetch waits for it;
    // a later fetch paints the last snapshot while a stale one refreshes.
    if (hasInventorySource(backend) && (req.query.warm === '1' || payload.skills === undefined)) {
      await readInventory(backend, cwd, { force: refreshRequested });
      payload = { ...getCapabilities(cwd, backend), backend };
    }
    // `refresh=1` is an explicit re-read after a settings write, so it warms
    // even when the cached list is non-empty; a stale marker lets a client that
    // connects later do the same on its first fetch. Each harness says whether
    // it can list its models without a turn; one that cannot only reports them
    // later as `models_update`.
    const warmRequested = req.query.warm === '1';
    const shouldWarm =
      warmRequested && (payload.models.length === 0 || req.query.refresh === '1' || capabilitiesAreStale(cwd, backend));
    if (shouldWarm) {
      const warm = harnessForBackend(backend)?.warmCapabilities;
      const warmed = warm ? await warm(cwd) : null;
      if (warmed) {
        payload = { ...getCapabilities(cwd, backend), backend };
        deps.broadcast({ type: 'models_update', backend, cwd, models: payload.models });
        deps.broadcast({ type: 'commands_update', backend, cwd, commands: payload.commands });
      }
    }
    res.json(payload);
  });

  router.get(
    '/attachments/:id',
    asyncRoute(async (req, res) => {
      const read = await readAttachmentAsync(req.params.id);
      if (!read) return sendError(res, 404, 'attachment_missing', '附件不存在');
      res.setHeader('Content-Type', read.mediaType);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.send(read.buffer);
    }),
  );

  router.get(
    '/extensions/icon',
    asyncRoute(async (req, res) => {
      const ref = await extensionIconRefAsync(req.query as Record<string, unknown>);
      if (!ref) return sendError(res, 404, 'extension_icon_missing', '插件图标不存在');
      const buffer = await readExtensionIconAsync(ref);
      if (!buffer) return sendError(res, 404, 'extension_icon_missing', '插件图标不存在');
      res.setHeader('Content-Type', ref.mediaType);
      // The signature is bound to the file's size and mtime, so the bytes
      // behind it cannot change without a new URL.
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      res.send(buffer);
    }),
  );

  /**
   * A browser cannot set headers on a WebSocket handshake, and the long-lived
   * key must not ride in the URL. The page trades its key for a ticket here,
   * then spends it on the upgrade.
   */
  router.post('/ws-ticket', (req, res) => {
    const identity = identityOf(req);
    if (!identity) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const rawClient = req.body && typeof req.body === 'object' ? (req.body as { client?: unknown }).client : undefined;
    const client = sanitizeWsClient(rawClient);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ticket: issueWsTicket({ ...identity, ...(client ? { client } : {}) }) });
  });

  router.get(
    '/projects',
    asyncRoute(async (_req, res) => {
      // The header is what tells a client the list is still partial, without a
      // race against a separate status request.
      res.setHeader('X-Hermit-Index', indexHeader());
      const projects = deps.transcript.listProjectsAsync
        ? await deps.transcript.listProjectsAsync()
        : deps.transcript.listProjects();
      res.json(projects);
    }),
  );

  router.post(
    '/projects',
    asyncRoute(async (req, res) => {
      // Registering a directory is how the rest of the API gets a cwd to work
      // in; every request here is authenticated, so the path is the user's own.
      const raw = typeof req.body?.path === 'string' ? req.body.path : '';
      if (!raw) return sendError(res, 400, 'request_malformed', 'path required');
      const target = resolveUserPath(raw);
      let info;
      try {
        info = await stat(target);
      } catch {
        info = null;
      }
      if (!info || !info.isDirectory()) {
        return sendError(res, 400, 'dir_missing', '目录不存在');
      }
      const canonical = await canonicalPathAsync(target);
      // Writes must not trust a cached relationship: the folder may have
      // become a worktree since the last read. The main root is the group a
      // claim on a worktree actually belongs to.
      const root = await worktrees.rootOfFreshAsync(target);
      await updateConfig(async (config) => {
        let changed = false;
        // One claim per folder, whichever spelling reached it (symlinks, trailing
        // slash): the display list dedupes by canonical path too.
        let present = false;
        for (const p of config.projects) {
          if ((await canonicalPathAsync(p.path)) === canonical) {
            present = true;
            break;
          }
        }
        if (!present) {
          config.projects.push({
            path: target,
            name: path.basename(target) || target,
            addedAt: new Date().toISOString(),
          });
          changed = true;
        }
        // Adding is also how a removed project comes back: clear its tombstone so
        // discovery does not keep it hidden. Compare canonically, since the
        // tombstone may have been written under another spelling of the folder.
        // A worktree claim represents the main checkout, so its tombstone counts
        // as the same project.
        const hidden = normalizeHiddenProjects(config.hiddenProjects);
        // Resolving to the group root also covers a tombstone stored under a
        // worktree spelling: it is the same folder group as the claim.
        const nextHidden: string[] = [];
        for (const item of hidden) {
          if ((await worktrees.rootOfFreshAsync(item)) !== root) nextHidden.push(item);
        }
        if (nextHidden.length !== hidden.length) {
          config.hiddenProjects = nextHidden;
          changed = true;
        }
        // Adding the source back is an explicit "make this a project again":
        // drop its merge in the same locked write so it cannot be left hidden
        // as a source of a group the user just detached it from. A worktree
        // path stands for the main checkout here too.
        const merges = normalizeProjectMerges(config.projectMerges);
        const nextMerges = [];
        for (const merge of merges) {
          if ((await worktrees.rootOfFreshAsync(merge.from)) !== root) nextMerges.push(merge);
        }
        if (nextMerges.length !== merges.length) {
          config.projectMerges = nextMerges;
          changed = true;
        }
        if (changed) bumpPreferencesRevision(config);
      });
      deps.notifySessionsChanged([], { reparse: false });
      res.json({
        id: deps.transcript.projectIdFor(target),
        path: target,
        name: path.basename(target) || target,
      });
    }),
  );

  // Restoring a removed project is an explicit claim, so it works even when
  // the folder is gone: the transcript (and its history) may still be worth
  // reading. The picker's POST /projects keeps its existence check. Settings
  // no longer lists tombstones; this stays as the API-level way back for a
  // project whose folder is gone.
  router.post(
    '/projects/restore',
    asyncRoute(async (req, res) => {
      const raw = typeof req.body?.path === 'string' ? req.body.path : '';
      if (!raw) return sendError(res, 400, 'request_malformed', 'path required');
      const target = resolveUserPath(raw);
      const canonical = await canonicalPathAsync(target);
      // The folder may be gone; the default worktree layout still resolves a
      // deleted worktree to its main checkout.
      const root = await worktrees.rootOfFreshAsync(target);
      await updateConfig(async (config) => {
        let changed = false;
        const hidden = normalizeHiddenProjects(config.hiddenProjects);
        const nextHidden: string[] = [];
        for (const item of hidden) {
          if ((await worktrees.rootOfFreshAsync(item)) !== root) nextHidden.push(item);
        }
        if (nextHidden.length !== hidden.length) {
          config.hiddenProjects = nextHidden;
          changed = true;
        }
        const merges = normalizeProjectMerges(config.projectMerges);
        const nextMerges = [];
        for (const merge of merges) {
          if ((await worktrees.rootOfFreshAsync(merge.from)) !== root) nextMerges.push(merge);
        }
        if (nextMerges.length !== merges.length) {
          config.projectMerges = nextMerges;
          changed = true;
        }
        let present = false;
        for (const p of config.projects) {
          if ((await canonicalPathAsync(p.path)) === canonical) {
            present = true;
            break;
          }
        }
        if (!present) {
          config.projects.push({
            path: target,
            name: path.basename(target) || target,
            addedAt: new Date().toISOString(),
          });
          changed = true;
        }
        if (changed) bumpPreferencesRevision(config);
      });
      deps.notifySessionsChanged([], { reparse: false });
      res.json({ id: deps.transcript.projectIdFor(target), path: target, name: path.basename(target) || target });
    }),
  );

  // Manual grouping. The source keeps running in its real cwd; only the
  // project list, cost summary, search labels and archived grouping change.
  router.post(
    '/projects/merge',
    asyncRoute(async (req, res) => {
      const rawFrom = typeof req.body?.from === 'string' ? req.body.from.trim() : '';
      const rawTo = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
      if (!rawFrom || !rawTo) return sendError(res, 400, 'request_malformed', 'from 和 to 必填');
      // A linked worktree already belongs to its main checkout. Merging the
      // worktree path would move the whole checkout under the target instead.
      if (worktrees.isWorktree(rawFrom)) {
        return sendError(res, 400, 'project_merge_invalid', 'worktree 已自动归入主项目');
      }
      // A write judges the current disk state, not a cached relationship: the
      // folder may have become a worktree since the last read.
      const from = worktrees.rootOfFresh(rawFrom);
      const to = worktrees.rootOfFresh(rawTo);
      if (from === to) {
        return sendError(res, 400, 'project_merge_invalid', '不能把项目合并到自身');
      }
      // Keep the user's spelling for display; normalize only when the input is
      // a worktree, where the stored path must be the main checkout.
      const storedFrom = from === canonicalPath(rawFrom) ? rawFrom : from;
      const storedTo = to === canonicalPath(rawTo) ? rawTo : to;
      const transcriptPaths = deps.transcript.listSessions().map((session) => session.projectPath);
      const result = await updateConfig((config) => {
        // Validation runs against the locked config snapshot, not the copy the
        // route read before waiting for the lock.
        const hidden = new Set(normalizeHiddenProjects(config.hiddenProjects).map(canonicalPath));
        // A removed project cannot be resurrected by merging it: its sessions
        // would reappear under the target while the project itself stays
        // tombstoned, and deleting a target later would take the group with it.
        if (hidden.has(from)) {
          return { ok: false as const, code: 'project_merge_source_unknown' as const, message: '源项目已被移除' };
        }
        if (hidden.has(to)) {
          return { ok: false as const, code: 'project_merge_target_unknown' as const, message: '目标项目已被移除' };
        }
        const known = new Set<string>();
        for (const value of [...config.projects.map((project) => project.path), ...transcriptPaths]) {
          known.add(value);
          const root = worktrees.rootOf(value);
          if (root !== canonicalPath(value)) known.add(root);
        }
        const checked = validateProjectMerge(config.projectMerges, storedFrom, storedTo, known, worktrees);
        if (!checked.ok) return checked;
        const source = canonicalPath(checked.merge.from);
        const merges = normalizeProjectMerges(config.projectMerges);
        const previous = merges.find((merge) => canonicalPath(merge.from) === source);
        const next = merges.filter((merge) => canonicalPath(merge.from) !== source);
        next.push(checked.merge);
        config.projectMerges = next;
        // `projectMerges` is part of every preferences snapshot: a changed
        // snapshot needs a new revision, or clients cannot order it against an
        // in-flight one and may silently drop the merge. Compare the stored
        // spelling too — a re-merge through another spelling is still a change.
        if (!previous || previous.from !== checked.merge.from || previous.to !== checked.merge.to) {
          bumpPreferencesRevision(config);
        }
        return { ok: true as const };
      });
      if (!result.ok) return sendError(res, 400, result.code, result.message);
      const preferences = getPreferences();
      deps.notifySessionsChanged([], { reparse: false });
      deps.broadcast({ type: 'preferences_changed', preferences });
      res.json(preferences);
    }),
  );

  router.post(
    '/projects/unmerge',
    asyncRoute(async (req, res) => {
      const from = typeof req.body?.from === 'string' ? req.body.from.trim() : '';
      if (!from || !path.isAbsolute(from)) {
        return sendError(res, 400, 'project_merge_invalid', 'from 必须是绝对路径');
      }
      const source = canonicalPath(from);
      await updateConfig((config) => {
        const merges = normalizeProjectMerges(config.projectMerges);
        const next = merges.filter((merge) => canonicalPath(merge.from) !== source);
        if (next.length === merges.length) return;
        config.projectMerges = next;
        // Same contract as merge: a changed preferences snapshot is a new
        // revision, even though the sidebar layout did not move.
        bumpPreferencesRevision(config);
      });
      const preferences = getPreferences();
      deps.notifySessionsChanged([], { reparse: false });
      deps.broadcast({ type: 'preferences_changed', preferences });
      res.json(preferences);
    }),
  );

  router.delete(
    '/projects/:id',
    asyncRoute<{ id: string }>(async (req, res) => {
      const projectPath = deps.transcript.projectPathFromId(req.params.id);
      if (!projectPath) return sendError(res, 400, 'project_missing', 'bad project id');
      // A delete must not act on a stale relationship: a folder that is a
      // worktree now must not tombstone the main checkout, and vice versa.
      const root = worktrees.rootOfFresh(projectPath);
      // A worktree row is a claim on the main checkout, not a project of its
      // own. Removing it must not touch the main checkout's merges or unread.
      const worktree = root !== canonicalPath(projectPath);
      const removed = await updateConfig((config) => {
        const groups = createProjectResolver(config.projectMerges, worktrees);
        if (!worktree && groups.sourceCanonicals.has(root)) {
          return { ok: false as const, code: 'project_merged' as const, unmerged: 0 };
        }
        // Removing a merge target must not remove its sources with it: drop the
        // merges that point here in the same locked write, so the sources come
        // back as standalone projects instead of disappearing from the sidebar
        // and the execution authorization set. Entries the one-hop index already
        // ignored (chains, cycles) must go too: leaving one behind would let it
        // become effective again after this row is tombstoned, resurrecting a
        // hidden project's sessions under another root.
        const merges = normalizeProjectMerges(config.projectMerges);
        const kept = merges.filter((merge) => {
          const from = worktrees.rootOf(merge.from);
          const to = worktrees.rootOf(merge.to);
          // Worktree folding can turn a stored entry into a self-merge.
          if (from === to) return false;
          if (!worktree && to === root) return false;
          return groups.groupOfCanonical(from) === to;
        });
        const unmerged = merges.length - kept.length;
        if (unmerged > 0) config.projectMerges = kept;
        config.projects = config.projects.filter((p) => p.path !== projectPath);
        // A tombstone, not just a delete: with discovery on, dropping the entry
        // alone would let the next scan bring the project straight back.
        // Newest first, so hitting the cap drops the oldest tombstone rather than
        // the removal the user just made. Removing a worktree claim needs no
        // tombstone: the folder still folds into its main checkout.
        if (!worktree) {
          config.hiddenProjects = normalizeHiddenProjects([
            projectPath,
            ...normalizeHiddenProjects(config.hiddenProjects),
          ]);
        }
        // `hiddenProjects` is part of every preferences snapshot; bumping the
        // revision keeps an older in-flight read from resurrecting it.
        bumpPreferencesRevision(config);
        return { ok: true as const, unmerged };
      });
      if (!removed.ok) {
        return sendError(res, 409, 'project_merged', '该项目已合并到其他项目，请先取消合并');
      }
      // The conversations leave the sidebar with the project; a mark that
      // survives would come back if the project is added again. A worktree
      // claim has no project row of its own, so its sessions stay with the
      // main checkout.
      if (!worktree) {
        try {
          const groups = createProjectResolver(loadConfig().projectMerges, worktrees);
          const target = groups.groupOfCanonical(canonicalPath(projectPath));
          const originIds = Object.entries(allSessionStates())
            .filter(([, state]) => {
              if (state.origin !== 'run' || !state.projectPath) return false;
              return groups.groupOfCanonical(canonicalPath(state.projectPath)) === target;
            })
            .map(([id]) => id);
          // Origin-record sessions are visible in the sidebar before their
          // transcript is listed, so they carry unread/waiting marks too and
          // must be cleared with the project like any other conversation.
          const sessionIds = new Set([
            ...deps.transcript.sessionsForProject(projectPath).map((session) => session.id),
            ...originIds,
          ]);
          await clearUnreadForSessions([...sessionIds]);
          await clearWaitingAckForSessions([...sessionIds]);
        } catch (error) {
          // A transcript scan must not turn "remove project" into a 500.
          console.error('[unread] 清理项目状态失败', error);
        }
      }
      deps.notifySessionsChanged([], { reparse: false });
      // The merge cascade changes `projectMerges` as well as `hiddenProjects`,
      // so other windows need the new preferences snapshot immediately.
      deps.broadcast({ type: 'preferences_changed', preferences: getPreferences() });
      res.json({ ok: true, unmerged: removed.unmerged });
    }),
  );

  // The sidebar alias is Hermit-only state: it never renames the folder on disk.
  router.patch(
    '/projects/:id',
    asyncRoute<{ id: string }>(async (req, res) => {
      const projectPath = deps.transcript.projectPathFromId(req.params.id);
      if (!projectPath) return sendError(res, 400, 'project_missing', 'bad project id');
      if (typeof req.body?.name !== 'string') {
        return sendError(res, 400, 'request_malformed', 'name 必须是字符串');
      }
      // Renaming a discovered project claims it: the user did something to it,
      // so it must survive a switch back to the claimed-only view.
      const canonical = canonicalPath(projectPath);
      // Renaming resolves the current disk state; a cached relationship could
      // create a worktree claim that shadows the main checkout's name.
      const root = worktrees.rootOfFresh(projectPath);
      // A worktree row already belongs to its main checkout; renaming it must
      // not create a worktree claim that shadows the root's name.
      const targetPath = root === canonical ? projectPath : root;
      // An empty alias falls back to the folder name, which is also what a
      // re-added project shows (removal drops the alias with the entry).
      const name = req.body.name.trim().slice(0, 120) || path.basename(targetPath) || targetPath;
      const renamed = await updateConfig((config) => {
        const groups = createProjectResolver(config.projectMerges, worktrees);
        if (groups.sourceCanonicals.has(root)) {
          return { ok: false as const, code: 'project_merged' as const };
        }
        let project = config.projects.find((p) => canonicalPath(p.path) === root);
        if (!project) {
          project = {
            path: targetPath,
            name: path.basename(targetPath) || targetPath,
            addedAt: new Date().toISOString(),
          };
          config.projects.push(project);
        }
        project.name = name;
        return { ok: true as const };
      });
      if (!renamed.ok) {
        return sendError(res, 409, 'project_merged', '该项目已合并到其他项目，请先取消合并');
      }
      deps.notifySessionsChanged([], { reparse: false });
      res.json({ id: deps.transcript.projectIdFor(targetPath), path: targetPath, name });
    }),
  );

  // Opens on the machine running Hermit (the one that owns the terminal).
  router.post(
    '/projects/:id/open',
    asyncRoute(async (req, res) => {
      const projectPath = deps.transcript.projectPathFromId(req.params.id);
      if (!projectPath) return sendError(res, 400, 'project_missing', 'bad project id');
      // Any visible project can be opened, discovered ones included; the helper
      // also requires the directory to still exist.
      const target = await registeredProjectPathAsync(projectPath, knownProjects);
      if (!target) {
        return sendError(res, 404, 'project_missing', '项目不在主侧栏中或目录不存在');
      }
      let info;
      try {
        info = await stat(target);
      } catch {
        return sendError(res, 404, 'project_missing', '项目不在主侧栏中或目录不存在');
      }
      // The same rule as a prose file link: an application bundle is revealed
      // instead of launched. A project is normally a plain directory.
      const reveal = shouldRevealInsteadOfOpen(target, info);
      void (reveal ? revealPathInSystem : openPathInSystem)(target).catch((error) => {
        console.warn('[project] 打开项目目录失败:', error);
      });
      res.json({ ok: true });
    }),
  );

  /**
   * The transcript summary for a session the read model actually lists. A
   * transcript with only control rows is filtered out of the list (for example
   * a skill-first turn); until it becomes substantive the origin record is the
   * visible source, and detail/mutations must not switch to the empty
   * transcript summary on their own.
   */
  const listedTranscript = (id: string): SessionSummary | null =>
    deps.transcript.listedSummary
      ? deps.transcript.listedSummary(id)
      : (deps.transcript.listSessions().find((session) => session.id === id) ?? null);

  /**
   * Raw, unmerged transcript/origin summary used both for 404 checks and as
   * the stable half of a state-write response. Resolved once before the write;
   * the response merges fresh live state onto it without reading the transcript
   * or asking the worker again.
   */
  const resolveSessionSummaryBase = async (
    id: string,
    req?: Request,
    res?: Response,
  ): Promise<{ base: SessionSummary; listed: boolean } | null> => {
    const pool = deps.interactivePool;
    if (!pool) {
      const state = getSessionState(id);
      const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
      const listed = origin ? listedTranscript(id) : null;
      const detail = origin && !listed ? null : deps.transcript.getSession(id);
      const base = detail?.summary ?? listed ?? origin;
      if (!base) return null;
      return { base, listed: listed !== null };
    }
    const state = getSessionState(id);
    const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
    const listed = listedTranscript(id);
    let base: SessionSummary | null = origin && !listed ? origin : listed;
    if (!base) {
      const file = deps.transcript.transcriptFile?.(id) ?? null;
      if (!file) return null;
      const backend = state.backend ?? backendOfSession(id) ?? 'claude-code';
      const abort = req && res ? bindAbort(req, res) : null;
      try {
        const meta = await pool.meta({
          sessionId: id,
          file,
          backend,
          ...(abort ? { signal: abort.signal } : {}),
        });
        base = meta?.summary ?? null;
      } finally {
        abort?.cleanup();
      }
    }
    if (!base) return null;
    return { base, listed: listed !== null };
  };

  const mergeSessionDynamic = (base: SessionSummary, id: string, listed: boolean): SessionSummary => {
    const snapshot = captureDynamicSnapshot(
      id,
      deps.runManager,
      prompts,
      listed,
      { state: getSessionState(id), backendHint: base.backend ?? null },
      deps.controls,
    );
    return mergeSummaryFromSnapshot(stripStateDerivedFields(base), snapshot, snapshot.backgroundOwned === true);
  };

  /**
   * Three-tier summary resolution when the interactive pool is active:
   * origin-not-listed uses the origin record without parsing; projection hits
   * reuse the listed summary; only remaining misses ask the worker for
   * summary-only metadata (no item parse).
   */
  const mergedSessionAsync = async (id: string, req?: Request, res?: Response): Promise<SessionSummary | null> => {
    const resolved = await resolveSessionSummaryBase(id, req, res);
    if (!resolved) return null;
    return mergeSessionDynamic(resolved.base, id, resolved.listed);
  };

  /** Pool-mode session action deps: summary/fork lookups stay in the worker. */
  const actionDepsFor = (req: Request, res: Response): SessionActionDeps | undefined => {
    const pool = deps.interactivePool;
    const base = deps.sessionActionDeps;
    if (!pool) return base;
    return {
      ...base,
      resolveSummary: async (sessionId) => {
        const listed = listedTranscript(sessionId);
        if (listed) return listed;
        return await mergedSessionAsync(sessionId, req, res);
      },
      resolveForkPoint: async (sessionId, backend, upToMessageId) => {
        const file = deps.transcript.transcriptFile?.(sessionId) ?? null;
        const abort = bindAbort(req, res);
        try {
          const result = await pool.forkPoint({
            sessionId,
            file,
            backend,
            upToMessageId,
            signal: abort.signal,
          });
          if (!result) return null;
          return result.forkPoint ?? result.turnId ?? null;
        } finally {
          abort.cleanup();
        }
      },
    };
  };

  /**
   * Conversation search. The index is built and refreshed in the background;
   * a request during the first build still answers from whatever is ready and
   * reports `index.ready=false`, which the palette uses to poll.
   */
  router.get('/search/sessions', (req, res) => {
    const raw = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
    const requested = Number(req.query.limit);
    // The palette asks for 20 at a time. A retry after an index refresh asks
    // for the rows already on screen (up to the full 200-row ceiling) so the
    // list does not collapse back to one page.
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(Math.trunc(requested), MAX_SEARCH_PAGE_SIZE)) : 20;
    const requestedOffset = Number(req.query.offset);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.min(Math.trunc(requestedOffset), 10_000)) : 0;
    // A client polling for the index build must not itself start a TTL
    // refresh; only the initial request for a query does.
    const refresh = req.query.refresh !== '0';
    res.setHeader('Cache-Control', 'no-store');
    res.json(searchSessions(raw, limit, offset, { refresh }));
  });

  router.get('/index/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(readModelStatus());
  });

  // Readiness probe for the e2e harness: 503 until both passes are done, so a
  // spec never starts against a half-built list. `/api/health` stays live.
  router.get('/index/ready', (_req, res) => {
    const status = readModelStatus();
    res.setHeader('Cache-Control', 'no-store');
    if (status.ready && !status.building && !status.textBuilding) {
      res.json(status);
      return;
    }
    res.status(503).json(status);
  });

  /**
   * Sidebar-sized summary: detail-only fields stay on `/sessions/:id`, and a
   * long preview is clipped to what a row can show. The cached session objects
   * are shared, so compacting never mutates them.
   */
  const compactSummary = (session: SessionSummary): SessionSummary => {
    const { context: _context, goal: _goal, lastTurnId: _lastTurnId, ...rest } = session;
    if (rest.preview && rest.preview.length > 80) rest.preview = rest.preview.slice(0, 80);
    return rest;
  };

  const mergedSessionList = async (projectId: string | null): Promise<SessionSummary[] | null> => {
    let sessions = deps.transcript.listSessions();
    const states = allSessionStates();
    let matchesProject: ((projectPath: string) => boolean) | undefined;
    if (projectId) {
      const projectPath = deps.transcript.projectPathFromId(projectId);
      if (!projectPath) return null;
      sessions = deps.transcript.sessionsForProjectAsync
        ? await deps.transcript.sessionsForProjectAsync(projectPath)
        : deps.transcript.sessionsForProject(projectPath);
      // Same grouping as sessionsForProject: the root, its merged sources and
      // worktree spellings all belong to one project.
      const originPaths: string[] = [];
      for (const state of Object.values(states)) {
        if (state.origin === 'run' && state.projectPath) originPaths.push(state.projectPath);
      }
      const matching = await projectGroupPathsAsync(projectPath, originPaths);
      matchesProject = (candidate) => matching.has(candidate);
    }
    const merged = withOriginRecords(sessions, states, matchesProject).map((session) =>
      mergeSummary(
        session,
        states[session.id] ?? {},
        deps.runManager.isWorking(session.id),
        deps.runManager.isRunning(session.id),
        prompts,
        deps.runManager.sessionActivity(session.id),
        deps.controls,
      ),
    );
    merged.sort((a, b) => {
      const ap = a.pinnedAt ? 1 : 0;
      const bp = b.pinnedAt ? 1 : 0;
      if (ap !== bp) return bp - ap;
      if (a.pinnedAt && b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt);
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return merged;
  };

  const sessionsRevision = () => deps.sessionsRevision?.() ?? 0;
  /** In-flight `/sessions/changes` builds, keyed by revision + sorted ids. */
  const sessionsChangesInFlight = new Map<string, Promise<SessionChanges>>();

  router.get(
    '/sessions',
    asyncRoute(async (req, res) => {
      const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
      // Capture the revision before projection so the header can never name a
      // later revision than the rows it accompanies.
      const revision = sessionsRevision();
      const merged = await mergedSessionList(projectId);
      if (!merged) return sendError(res, 400, 'project_missing', 'bad project id');
      const compact = req.query.compact === '1';
      res.setHeader('X-Hermit-Index', indexHeader());
      res.setHeader('X-Hermit-Sessions-Revision', String(revision));
      void sendJson(req, res, compact ? merged.map(compactSummary) : merged);
    }),
  );

  /**
   * Incremental sidebar refresh: the current summary for a bounded set of ids
   * instead of the whole list. The revision lets the client drop a response
   * that was overtaken by a newer broadcast.
   */
  router.post(
    '/sessions/changes',
    asyncRoute(async (req, res) => {
      const rawIds = (req.body as { ids?: unknown } | undefined)?.ids;
      if (
        !Array.isArray(rawIds) ||
        rawIds.length > 500 ||
        rawIds.some((id) => typeof id !== 'string' || !id || id.length > 200)
      ) {
        return sendError(res, 400, 'request_malformed', 'ids must be an array of at most 500 session ids');
      }
      recordSessionsChangesRequest();
      const ids = [...new Set(rawIds as string[])];
      // Capture before building either the rows or the project list so the whole
      // payload describes one revision.
      const revision = sessionsRevision();
      const flightKey = sessionsChangesFlightKey(revision, ids);
      let flight = sessionsChangesInFlight.get(flightKey);
      if (flight) {
        recordSessionsChangesCoalesced();
      } else {
        recordSessionsChangesBuildStart();
        flight = (async (): Promise<SessionChanges> => {
          let sessions: SessionSummary[] = [];
          if (ids.length > 0) {
            const { states, originIds } = sessionStatesSnapshot();
            const merged: SessionSummary[] = [];
            for (const id of ids) {
              const listed = listedTranscript(id);
              if (listed) {
                merged.push(
                  mergeSummary(
                    listed,
                    states[id] ?? {},
                    deps.runManager.isWorking(id),
                    deps.runManager.isRunning(id),
                    prompts,
                    deps.runManager.sessionActivity(id),
                    deps.controls,
                  ),
                );
                continue;
              }
              if (!originIds.has(id)) continue;
              const state = states[id];
              const origin = state ? sessionOriginSummary(id, state) : null;
              if (!origin) continue;
              merged.push(
                mergeSummary(
                  origin,
                  state ?? {},
                  deps.runManager.isWorking(id),
                  deps.runManager.isRunning(id),
                  prompts,
                  deps.runManager.sessionActivity(id),
                  deps.controls,
                ),
              );
            }
            merged.sort((a, b) => {
              const ap = a.pinnedAt ? 1 : 0;
              const bp = b.pinnedAt ? 1 : 0;
              if (ap !== bp) return bp - ap;
              if (a.pinnedAt && b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt);
              return b.updatedAt.localeCompare(a.updatedAt);
            });
            sessions = merged.map(compactSummary);
          }
          let projects: SessionChanges['projects'];
          if (deps.transcript.listProjectsAsync) {
            recordSessionsChangesProjectsCall();
            projects = await deps.transcript.listProjectsAsync();
          } else {
            projects = deps.transcript.listProjects();
          }
          const present = new Set(sessions.map((session) => session.id));
          const removed = ids.filter((id) => !present.has(id));
          return {
            revision,
            sessions,
            removed,
            projects,
          };
        })();
        sessionsChangesInFlight.set(flightKey, flight);
        void flight
          .finally(() => {
            if (sessionsChangesInFlight.get(flightKey) === flight) sessionsChangesInFlight.delete(flightKey);
            recordSessionsChangesBuildEnd();
          })
          .catch(() => undefined);
      }
      const payload = await flight;
      res.setHeader('X-Hermit-Index', indexHeader());
      res.setHeader('Cache-Control', 'no-store');
      void sendJson(req, res, payload);
    }),
  );

  /**
   * Export prepare: compares the active Hermit run's materialized live items
   * with the persisted transcript snapshot and returns the download
   * coordinates. In pool mode the worker returns only lightweight persisted
   * identities; the main thread performs no transcript parse. Tests without a
   * pool keep the legacy synchronous handler below.
   */
  router.get(
    '/sessions/:id/export/prepare',
    asyncRoute(async (req, res) => {
      const query = parseExportQuery(req.query as Record<string, unknown>);
      if (!query) return sendError(res, 400, 'export_format_invalid', 'unsupported export format');
      const releaseExport = deps.exportActivity?.enter();
      const pool = deps.interactivePool;
      if (!pool) {
        try {
          const prepared = await prepareSessionExportAsync(
            { transcript: deps.transcript, runManager: deps.runManager },
            req.params.id,
            query,
          );
          if (!prepared) return sendError(res, 404, 'session_missing', 'session not found');
          res.setHeader('Cache-Control', 'no-store');
          res.json(prepared);
          return;
        } finally {
          releaseExport?.();
        }
      }
      const id = req.params.id;
      const abort = bindAbort(req, res);
      void (async () => {
        try {
          const file = deps.transcript.transcriptFile?.(id) ?? null;
          if (!file) {
            abort.cleanup();
            return sendError(res, 404, 'session_missing', 'session not found');
          }
          const backend = getSessionState(id).backend ?? backendOfSession(id) ?? 'claude-code';
          let snapshot: Awaited<ReturnType<typeof pool.exportPrepare>> = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              snapshot = await pool.exportPrepare({ sessionId: id, file, backend, signal: abort.signal });
              break;
            } catch (error) {
              if (error instanceof InteractiveJobError && error.code === 'transcript_changed' && attempt === 0) {
                continue;
              }
              throw error;
            }
          }
          abort.cleanup();
          if (!snapshot) return sendError(res, 404, 'session_missing', 'session not found');
          if (res.headersSent || res.writableEnded) return;
          const transcriptVersion = await transcriptVersionForSummaryAsync(
            deps.transcript,
            id,
            snapshot.summary,
            snapshot.itemCount,
          );
          const prepared = finalizePrepareExport({ runManager: deps.runManager }, id, query, {
            transcriptVersion,
            filename: sessionExportFilename({ summary: snapshot.summary }, query.format, query.locale),
            identity: {
              itemIds: snapshot.itemIds,
              messageIds: snapshot.messageIds,
              toolUseIds: snapshot.toolUseIds,
            },
          });
          res.setHeader('Cache-Control', 'no-store');
          res.json(prepared);
        } catch (error) {
          abort.cleanup();
          if (res.headersSent || res.writableEnded) return;
          if (sendInteractiveError(res, error)) return;
          sendError(res, 500, 'export_failed', error instanceof Error ? error.message : 'export failed');
        } finally {
          releaseExport?.();
        }
      })();
    }),
  );

  router.get('/sessions/:id/export/stream', (req, res) => {
    const query = parseExportQuery(req.query as Record<string, unknown>);
    if (!query) return sendError(res, 400, 'export_format_invalid', 'unsupported export format');
    const releaseExport = deps.exportActivity?.enter();
    const pool = deps.interactivePool;
    if (!pool) {
      const abort = new AbortController();
      const onAbort = (): void => {
        if (!abort.signal.aborted) abort.abort();
      };
      req.on('aborted', onAbort);
      res.on('close', onAbort);
      void streamSessionExport(
        res,
        { transcript: deps.transcript, runManager: deps.runManager },
        req.params.id,
        query,
        {
          origin: requestOrigin(req),
          signal: abort.signal,
        },
      ).finally(() => {
        req.off('aborted', onAbort);
        res.off('close', onAbort);
        releaseExport?.();
      });
      return;
    }
    const id = req.params.id;
    const abort = bindAbort(req, res);
    void (async () => {
      try {
        const file = deps.transcript.transcriptFile?.(id) ?? null;
        if (!file) {
          abort.cleanup();
          return sendError(res, 404, 'session_missing', 'session not found');
        }
        const backend = getSessionState(id).backend ?? backendOfSession(id) ?? 'claude-code';
        const options = {
          format: query.format,
          locale: query.locale,
          themeFamily: query.themeFamily,
          theme: query.theme,
          uiFontSize: query.uiFontSize,
          codeFontSize: query.codeFontSize,
          origin: requestOrigin(req),
          exportedAt: new Date().toISOString(),
        };
        let result: unknown;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            result = await pool.exportStream(
              { sessionId: id, file, backend, options, signal: abort.signal },
              {
                onMeta: async (meta) => {
                  if (res.headersSent || res.writableEnded || res.destroyed) return null;
                  res.status(200);
                  res.setHeader(
                    'Content-Type',
                    meta.contentType ??
                      (query.format === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8'),
                  );
                  res.setHeader(
                    'Content-Disposition',
                    `attachment; filename*=UTF-8''${encodeURIComponent(
                      meta.filename ?? (query.format === 'markdown' ? 'session.md' : 'session.html'),
                    )}`,
                  );
                  res.setHeader('Cache-Control', 'no-store');
                  res.setHeader('X-Content-Type-Options', 'nosniff');
                  return { gzip: false };
                },
                onChunk: (chunk) => writeExportChunk(res, chunk, abort.signal),
              },
            );
            break;
          } catch (error) {
            if (
              !res.headersSent &&
              error instanceof InteractiveJobError &&
              error.code === 'transcript_changed' &&
              attempt === 0
            ) {
              continue;
            }
            throw error;
          }
        }
        abort.cleanup();
        if (result === null && !res.headersSent) return sendError(res, 404, 'session_missing', 'session not found');
        if (!res.headersSent) return sendError(res, 404, 'session_missing', 'session not found');
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch (error) {
        abort.cleanup();
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          return;
        }
        if (res.writableEnded) return;
        if (sendInteractiveError(res, error)) return;
        sendError(res, 500, 'export_failed', error instanceof Error ? error.message : 'export failed');
      } finally {
        releaseExport?.();
      }
    })();
  });

  /** Complete metadata backfill for a partial tail of one content version. */
  // Deterministic single-slot scheduler with per-key jobs. A waiter is counted
  // before the queue is pumped, and jobs leave the slot map only by identity,
  // so a fresh job is never discarded before its first caller starts waiting
  // and an abandoned job can never drop its successor.
  interface MetadataSlotJob {
    key: string;
    controller: AbortController;
    waiters: number;
    started: boolean;
    settled: boolean;
    canceled: boolean;
    work: (signal: AbortSignal) => Promise<DetailPipelineResponse | null>;
    promise: Promise<DetailPipelineResponse | null>;
    resolve: (value: DetailPipelineResponse | null) => void;
    reject: (error: unknown) => void;
  }
  const metadataSlots = new Map<string, MetadataSlotJob>();
  const metadataPendingQueue: MetadataSlotJob[] = [];
  let metadataBusy = false;
  const removeMetadataJob = (job: MetadataSlotJob): void => {
    if (metadataSlots.get(job.key) === job) metadataSlots.delete(job.key);
    const index = metadataPendingQueue.indexOf(job);
    if (index >= 0) metadataPendingQueue.splice(index, 1);
  };
  const pumpMetadata = (): void => {
    if (metadataBusy) return;
    for (;;) {
      const job = metadataPendingQueue.shift();
      if (!job) return;
      if (job.canceled || job.settled || job.waiters <= 0) {
        if (!job.settled) {
          job.settled = true;
          job.resolve(null);
        }
        if (metadataSlots.get(job.key) === job) metadataSlots.delete(job.key);
        continue;
      }
      metadataBusy = true;
      job.started = true;
      void Promise.resolve()
        .then(() => job.work(job.controller.signal))
        .then(
          (value) => {
            job.settled = true;
            job.resolve(value);
          },
          (error) => {
            job.settled = true;
            job.reject(error);
          },
        )
        .finally(() => {
          if (metadataSlots.get(job.key) === job) metadataSlots.delete(job.key);
          metadataBusy = false;
          pumpMetadata();
        });
      return;
    }
  };
  const acquireMetadataJob = (
    key: string,
    work: (signal: AbortSignal) => Promise<DetailPipelineResponse | null>,
  ): MetadataSlotJob => {
    let job = metadataSlots.get(key);
    if (!job) {
      const controller = new AbortController();
      let resolve!: (value: DetailPipelineResponse | null) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<DetailPipelineResponse | null>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Every waiter can leave before the work fails; keep that rejection
      // observed so an abandoned request never becomes an unhandled rejection.
      void promise.catch(() => {});
      job = {
        key,
        controller,
        waiters: 0,
        started: false,
        settled: false,
        canceled: false,
        work,
        promise,
        resolve,
        reject,
      };
      metadataSlots.set(key, job);
      metadataPendingQueue.push(job);
    }
    job.waiters += 1;
    pumpMetadata();
    return job;
  };
  const awaitMetadataJob = async (
    job: MetadataSlotJob,
    signal: AbortSignal,
  ): Promise<DetailPipelineResponse | null> => {
    let released = false;
    const release = (abandoned: boolean): void => {
      if (released) return;
      released = true;
      job.waiters = Math.max(0, job.waiters - 1);
      if (!abandoned || job.settled || job.canceled || job.waiters > 0) return;
      job.canceled = true;
      removeMetadataJob(job);
      if (job.started) job.controller.abort();
    };
    if (signal.aborted) {
      release(true);
      return null;
    }
    return await new Promise<DetailPipelineResponse | null>((resolve, reject) => {
      const onAbort = (): void => {
        release(true);
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      job.promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          release(false);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          release(false);
          reject(error);
        },
      );
    });
  };

  router.get('/sessions/:id', (req, res, next) => {
    if (req.query.metadata !== 'complete') return next();
    const id = req.params.id;
    const pool = deps.interactivePool;
    if (!pool) return next();
    const requested = typeof req.query.version === 'string' ? req.query.version : null;
    void (async () => {
      await refreshTurnDurations();
      const state = getSessionState(id);
      const listed = listedTranscript(id) !== null;
      const file = deps.transcript.transcriptFile?.(id) ?? null;
      if (!file && state.origin !== 'run') {
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      const view = readModelTail(id) ?? (await loadModelTail(id));
      if (!view) return next();
      const epoch = currentDetailEpoch();
      if (requested && requested !== view.metaVersion) {
        res.status(409).json({
          error: 'stale',
          code: 'stale',
          metaVersion: view.metaVersion,
          contentOrder: view.contentOrder,
          ...(epoch ? { epoch } : {}),
        });
        return;
      }
      const cachedResult = await resolveFullTailMeta(id, view.metaVersion, view.contentOrder);
      if (cachedResult.stale) {
        const latest = readModelTail(id);
        res.status(409).json({
          error: 'stale',
          code: 'stale',
          ...(latest ? { metaVersion: latest.metaVersion, contentOrder: latest.contentOrder } : {}),
          ...(epoch ? { epoch } : {}),
        });
        return;
      }
      const cached = cachedResult.meta;
      if (cached) {
        const captured = captureDynamicSnapshotWithOrder(
          id,
          deps.runManager,
          prompts,
          listed,
          { state },
          deps.controls,
        );
        const taskSnapshot = captured.snapshot;
        const cachedTasks = Array.isArray(cached.tasks) ? (cached.tasks as BackgroundTaskInfo[]) : undefined;
        const needsResumes =
          cachedTasks?.some((task) => task.status === 'running' && task.taskType === 'local_agent') === true;
        const settledTasks = settleSnapshotTasks(
          cachedTasks ?? [],
          taskSnapshot,
          needsResumes ? await sessionResumeTimesAsync(id) : undefined,
        );
        const taskView = sessionTaskViewFromSnapshot(settledTasks, taskSnapshot);
        const summary = mergeSummaryFromSnapshot(
          stripStateDerivedFields(view.tail.summary),
          taskSnapshot,
          taskSnapshot.backgroundOwned === true,
        );
        res.json({
          sessionId: id,
          metaVersion: view.metaVersion,
          contentOrder: view.contentOrder,
          stateOrder: captured.stateOrder,
          metadataComplete: true,
          ...(epoch ? { epoch } : {}),
          summary,
          ...(Array.isArray(cached.turns) ? { turns: cached.turns } : {}),
          ...(Array.isArray(cached.branches) ? { branches: cached.branches } : {}),
          tasks: taskView.tasks ?? [],
          tasksComplete: true,
          ...(taskView.tasksStale ? { tasksStale: true } : {}),
        });
        return;
      }
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      const abort = new AbortController();
      const onAbort = (): void => {
        if (!res.writableEnded) abort.abort();
      };
      req.on('aborted', onAbort);
      res.on('close', onAbort);
      const cleanup = (): void => {
        req.off('aborted', onAbort);
        res.off('close', onAbort);
      };
      const jobKey = `${id}\u0000${view.metaVersion}`;
      const job = acquireMetadataJob(jobKey, async (signal) => {
        const snapshot = captureDynamicSnapshot(id, deps.runManager, prompts, listed, { state }, deps.controls);
        const backend = snapshot.recordedBackend ?? backendOfSession(id) ?? 'claude-code';
        const turnDurations = readTurnDurations(id);
        const includeSubagents = backend === 'claude-code';
        const displayTitle = backend === 'codex' ? codexPoolDisplayTitle(id) : undefined;
        const versionInputs = await captureDetailEtagSnapshotAsync({
          sessionId: id,
          file,
          snapshot,
          includeSubagents,
        });
        return await pool.detail({
          sessionId: id,
          file,
          backend,
          snapshot,
          query: {},
          includeSubagents,
          turnDurations,
          ...(displayTitle !== undefined ? { displayTitle } : {}),
          versionInputs: {
            fileIdentity: versionInputs.fileVersion,
            subagentsDigest: versionInputs.subagentsVersion,
          },
          signal,
        });
      });
      try {
        const detail = await awaitMetadataJob(job, abort.signal);
        cleanup();
        if (res.headersSent || res.writableEnded || res.destroyed || abort.signal.aborted) return;
        if (!detail) {
          sendError(res, 409, 'transcript_job_canceled', 'metadata completion was canceled');
          return;
        }
        const current = await loadModelTail(id);
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        if (!current || current.metaVersion !== view.metaVersion) {
          res.status(409).json({
            error: 'stale',
            code: 'stale',
            ...(current ? { metaVersion: current.metaVersion, contentOrder: current.contentOrder } : {}),
          });
          return;
        }
        const meta = {
          ...(detail.turns ? { turns: detail.turns } : {}),
          ...(detail.branches ? { branches: detail.branches } : {}),
          ...(detail.tasks ? { tasks: detail.tasks } : {}),
        };
        const cachedOk = storeModelTailMeta(id, view.metaVersion, meta);
        const captured = captureDynamicSnapshotWithOrder(
          id,
          deps.runManager,
          prompts,
          listed,
          { state },
          deps.controls,
        );
        const responseSnapshot = captured.snapshot;
        const detailTasks = detail.tasks as BackgroundTaskInfo[] | undefined;
        const needsResumes =
          detailTasks?.some((task) => task.status === 'running' && task.taskType === 'local_agent') === true;
        const settledTasks = settleSnapshotTasks(
          detailTasks,
          responseSnapshot,
          needsResumes ? await sessionResumeTimesAsync(id) : undefined,
        );
        const taskView = sessionTaskViewFromSnapshot(settledTasks, responseSnapshot);
        const summary = mergeSummaryFromSnapshot(
          stripStateDerivedFields(view.tail.summary),
          responseSnapshot,
          responseSnapshot.backgroundOwned === true,
        );
        res.json({
          sessionId: id,
          metaVersion: view.metaVersion,
          contentOrder: view.contentOrder,
          stateOrder: captured.stateOrder,
          metadataComplete: true,
          ...(epoch ? { epoch } : {}),
          summary,
          ...(detail.turns ? { turns: detail.turns } : {}),
          ...(detail.branches ? { branches: detail.branches } : {}),
          tasks: taskView.tasks ?? [],
          tasksComplete: true,
          ...(taskView.tasksStale || detail.tasksStale ? { tasksStale: true } : {}),
          ...(cachedOk ? {} : { metadataUncached: true }),
        });
      } catch (error) {
        cleanup();
        if (res.headersSent || res.writableEnded || res.destroyed || abort.signal.aborted) return;
        if (sendInteractiveError(res, error)) return;
        sendError(res, 500, 'transcript_read_failed', error instanceof Error ? error.message : 'metadata failed');
      }
    })();
  });

  /**
   * Tail-first standard page. Only an explicit `tail=1` (or the exact legacy
   * mobile standard window) may use the versioned projection; partial
   * metadata additionally requires `tail=1&acceptMetadataPartial=1`.
   */
  router.get('/sessions/:id', (req, res, next) => {
    const id = req.params.id;
    const pool = deps.interactivePool;
    if (!pool) return next();
    const after = typeof req.query.after === 'string' && req.query.after ? req.query.after : null;
    const before = typeof req.query.before === 'string' ? req.query.before : null;
    const around = typeof req.query.around === 'string' && req.query.around ? req.query.around : null;
    if (after || before || around) return next();
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : null;
    const maxBytesRaw = typeof req.query.maxBytes === 'string' ? req.query.maxBytes : null;
    const limit = limitRaw !== null && Number.isFinite(Number(limitRaw)) ? Math.trunc(Number(limitRaw)) : null;
    const maxBytes =
      maxBytesRaw !== null && Number.isFinite(Number(maxBytesRaw)) ? Math.trunc(Number(maxBytesRaw)) : null;
    const explicitTail = req.query.tail === '1';
    const legacyMobileWindow = limit === TAIL_LIMIT && maxBytes === TAIL_MAX_BYTES;
    if (!explicitTail && !legacyMobileWindow) return next();
    if (!explicitTail && maxBytes === null) return next();
    if (!explicitTail && maxBytes !== null && maxBytes !== TAIL_MAX_BYTES) return next();
    const acceptMetadataPartial = explicitTail && req.query.acceptMetadataPartial === '1';
    const boundedRequested = explicitTail && req.query.bounded === '1';
    const window = normalizeTailWindowRequest({ limit, maxBytes });
    // Explicit bounded requests may carry the client's known version so the
    // server can answer the deterministic `current` shape without a payload.
    let boundedKnown: { metaVersion: string; contentOrder: ContentOrder } | undefined;
    if (boundedRequested) {
      const knownMeta = typeof req.query.metaVersion === 'string' ? req.query.metaVersion : null;
      const rawContentOrder = typeof req.query.contentOrder === 'string' ? req.query.contentOrder : null;
      if (knownMeta && rawContentOrder) {
        try {
          const parsed = JSON.parse(rawContentOrder) as unknown;
          if (isOrder(parsed) && typeof (parsed as { epoch?: unknown }).epoch === 'string') {
            boundedKnown = { metaVersion: knownMeta, contentOrder: parsed as ContentOrder };
          }
        } catch {
          /* malformed known version is ignored */
        }
      }
    }
    void (async () => {
      await refreshTurnDurations();
      const state = getSessionState(id);
      const listed = listedTranscript(id) !== null;
      const file = deps.transcript.transcriptFile?.(id) ?? null;
      if (!file && state.origin !== 'run') return next();
      let result;
      const capture = () =>
        captureDynamicSnapshotWithOrder(id, deps.runManager, prompts, listed, { state }, deps.controls);
      const logBounded = (
        outcome: string,
        reason: string,
        detail: string | undefined,
        bytes: number,
        itemCount: number,
        truncatedCount: number,
        partialTurn: boolean,
        hasMoreBefore: boolean,
      ): void => {
        try {
          diagnosticsLog.info('session_detail_bounded', {
            sessionId: id,
            outcome,
            reason,
            ...(detail ? { detail } : {}),
            bytes,
            itemCount,
            truncatedItems: truncatedCount,
            partialTurn,
            hasMoreBefore,
          });
        } catch {
          /* diagnostics only */
        }
      };
      const sendUnavailable = async (
        status: 422 | 503,
        outcome: 'transient' | 'unavailable',
        reason: SessionTailSkipReason,
        extra: { detail?: string; retryAfterMs?: number } = {},
      ): Promise<void> => {
        if (res.headersSent || res.writableEnded) return;
        const epoch = currentDetailEpoch() ?? '';
        const stateOrder = getDetailVersions().nextStateOrder();
        const bounded = {
          outcome,
          reason,
          ...(extra.detail ? { detail: extra.detail } : {}),
          ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
          stateOrder,
          epoch,
        };
        const payload = { code: 'session_detail_unavailable', bounded };
        const bytes = Buffer.byteLength(JSON.stringify(payload));
        if (extra.retryAfterMs !== undefined) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(extra.retryAfterMs / 1000))));
        }
        res.status(status);
        logBounded(outcome, reason, extra.detail, bytes, 0, 0, false, false);
        await sendJson(req, res, payload);
      };
      const sendBoundedProjection = async (
        reason: SessionTailSkipReason,
        detail: string | undefined,
      ): Promise<boolean> => {
        const captured = capture();
        const snapshot = captured.snapshot;
        const view = readModelTail(id) ?? (await loadModelTail(id));
        let sourceItems: Item[];
        let baseSummary: SessionSummary;
        let sourceTurns: SessionDetail['turns'];
        let sourceBranches: SessionDetail['branches'];
        let sourceTasks: SessionDetail['tasks'];
        let historyTruncated = false;
        let metadataComplete = false;
        let metadataPartial = false;
        let metadataOmitted: { turns?: number; branches?: number; tasks?: number } | undefined;
        let metaVersion: string;
        let contentOrder: ContentOrder;
        if (view) {
          sourceItems = view.tail.items;
          baseSummary = view.tail.summary ?? listedTranscript(id) ?? sessionOriginSummary(id, snapshot.state)!;
          sourceTurns = view.tail.turns;
          sourceBranches = view.tail.branches;
          sourceTasks = view.tail.tasks;
          historyTruncated = view.tail.historyTruncated === true;
          metadataComplete = view.tail.metadataComplete === true;
          metadataPartial = view.tail.metadataPartial === true;
          metadataOmitted = view.tail.metadataOmitted;
          metaVersion = view.metaVersion;
          contentOrder = view.contentOrder;
        } else {
          // The read-model tail projection is unavailable for this session
          // (e.g. a single newest row over the 512 KiB tail window cap). Parse
          // in the interactive worker (never on the main thread) and build the
          // bounded newest turn from the parsed detail instead of falling back
          // to the old 384 KiB page.
          const backend = snapshot.recordedBackend ?? backendOfSession(id) ?? 'claude-code';
          const originNotListed = !listed && state.origin === 'run';
          const originSummary = originNotListed ? sessionOriginSummary(id, state) : null;
          let parsed: SessionDetail | null = null;
          let registered: { metaVersion: string; contentOrder: ContentOrder } | null = null;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const attemptDurations = readTurnDurations(id);
              const beforeInputs =
                !originNotListed && file
                  ? await transcriptVersionInputsAsync({
                      file,
                      sessionId: id,
                      parserVersion: parserVersionFor(backend),
                      turnDurations: attemptDurations,
                    })
                  : null;
              const candidate = (await pool.detail({
                sessionId: id,
                file: originNotListed ? null : file,
                backend: snapshot.recordedBackend ?? backend,
                snapshot,
                query: {},
                ...(originNotListed && originSummary
                  ? { emptyBase: { summary: originSummary, items: [], turns: [] } }
                  : {}),
                includeSubagents: !originNotListed && backend === 'claude-code',
                turnDurations: attemptDurations,
                ...(beforeInputs
                  ? {
                      versionInputs: {
                        fileIdentity: beforeInputs.fileIdentity,
                        subagentsDigest: beforeInputs.subagentsDigest ?? '',
                      },
                    }
                  : {}),
              })) as SessionDetail | null;
              if (!candidate) {
                parsed = null;
                break;
              }
              if (beforeInputs) {
                const afterInputs = await transcriptVersionInputsAsync({
                  file: file!,
                  sessionId: id,
                  parserVersion: parserVersionFor(backend),
                  turnDurations: readTurnDurations(id),
                });
                if (
                  afterInputs.fileIdentity !== beforeInputs.fileIdentity ||
                  afterInputs.subagentsDigest !== beforeInputs.subagentsDigest ||
                  afterInputs.turnDurationsDigest !== beforeInputs.turnDurationsDigest
                ) {
                  if (attempt === 0) continue;
                  return false;
                }
                const version = getDetailVersions().registerCurrent(id, beforeInputs);
                registered = { metaVersion: version.metaVersion, contentOrder: version.contentOrder };
              }
              parsed = candidate;
              break;
            } catch {
              return false;
            }
          }
          if (!parsed || parsed.items.length === 0) return false;
          sourceItems = parsed.items;
          baseSummary = parsed.summary ?? listedTranscript(id) ?? sessionOriginSummary(id, snapshot.state) ?? null!;
          if (!baseSummary) return false;
          sourceTurns = parsed.turns;
          sourceBranches = parsed.branches;
          sourceTasks = parsed.tasks;
          historyTruncated = parsed.historyTruncated === true;
          metadataComplete = true;
          metaVersion = registered?.metaVersion ?? `bounded:${captured.stateOrder.epoch}:${captured.stateOrder.seq}`;
          contentOrder = registered?.contentOrder ?? captured.stateOrder;
        }
        const selection = selectBoundedItems(sourceItems, {
          ...(historyTruncated ? { hasMoreBefore: true } : {}),
          before: sourceItems[0]?.id ?? null,
        });
        if (!selection) return false;
        const baseFor = {
          summary: baseSummary,
          ...(sourceTurns ? { turns: sourceTurns } : {}),
          ...(sourceBranches ? { branches: sourceBranches } : {}),
          ...(sourceTasks ? { tasks: sourceTasks } : {}),
        };
        const built = buildDetailResponse(
          {
            ...baseFor,
            items: selection.items,
          },
          snapshot,
          {},
        ) as Extract<ReturnType<typeof buildDetailResponse>, { summary: unknown }>;
        const epoch = captured.stateOrder.epoch || contentOrder.epoch;
        const boundedFor = (
          fitted: BoundedSelection,
          outcome: 'bounded',
          hasMoreBefore: boolean,
          before: string | null,
          partialTurn: boolean,
        ) => ({
          outcome,
          reason,
          ...(detail ? { detail } : {}),
          ...(fitted.truncatedItems.length > 0 ? { truncatedItems: fitted.truncatedItems } : {}),
          partialTurn,
          hasMoreBefore,
          before,
          contentOrder,
          metaVersion,
          stateOrder: captured.stateOrder,
          epoch,
        });
        const initialBounded = boundedFor(
          selection,
          'bounded',
          selection.hasMoreBefore,
          selection.before,
          selection.partialTurn,
        );
        const basePayload = (
          items: typeof built.items,
          hasMoreBefore: boolean,
          before: string | null,
          partialTurn: boolean,
        ) => ({
          summary: built.summary,
          items,
          ...(sourceTurns ? { turns: sourceTurns } : {}),
          ...(sourceBranches ? { branches: sourceBranches } : {}),
          ...(built.tasks !== undefined ? { tasks: built.tasks } : {}),
          ...(built.tasksStale ? { tasksStale: true } : {}),
          tasksComplete: false,
          hasMoreBefore,
          before,
          ...(historyTruncated || partialTurn ? { historyTruncated: true } : {}),
          metaVersion,
          contentOrder,
          stateOrder: captured.stateOrder,
          metadataComplete,
          ...(metadataPartial ? { metadataPartial: true } : {}),
          ...(metadataOmitted ? { metadataOmitted } : {}),
          bounded: initialBounded,
        });
        const fitted = fitBoundedSelection(
          selection,
          (items) => {
            const meta = {
              ...initialBounded,
              truncatedItems: selection.truncatedItems.filter((entry) =>
                items.some((item) => item.id === entry.itemId),
              ),
              before: items[0]?.id ?? null,
            };
            return Buffer.byteLength(
              JSON.stringify({
                ...basePayload(items, true, items[0]?.id ?? null, true),
                bounded: meta,
              }),
            );
          },
          TAIL_FRAME_MAX_BYTES,
        );
        if (!fitted) {
          // Single newest item still too large with the summary: bound it
          // further to half the frame cap before giving up.
          const last = built.items[built.items.length - 1];
          if (!last) return false;
          const slim = boundSelectedItem(last, Math.floor(TAIL_FRAME_MAX_BYTES / 2));
          if (!slim) return false;
          const items = [slim.item];
          const truncatedItems = [
            ...selection.truncatedItems.filter((entry) => entry.itemId === slim.item.id),
            ...(slim.truncated ? [slim.truncated] : []),
          ].filter((entry, index, all) => all.findIndex((other) => other.itemId === entry.itemId) === index);
          const bounded = {
            ...initialBounded,
            truncatedItems,
            hasMoreBefore: true,
            before: slim.item.id,
            partialTurn: true,
          };
          const payload = {
            ...basePayload(items, true, slim.item.id, true),
            bounded,
          };
          const bytes = Buffer.byteLength(JSON.stringify(payload));
          if (bytes > TAIL_FRAME_MAX_BYTES) return false;
          logBounded('bounded', reason, detail, bytes, items.length, truncatedItems.length, true, true);
          if (res.headersSent || res.writableEnded) return true;
          await sendJson(req, res, payload);
          return true;
        }
        const bounded = {
          ...initialBounded,
          truncatedItems: fitted.truncatedItems,
          hasMoreBefore: fitted.hasMoreBefore,
          before: fitted.before,
          partialTurn: fitted.partialTurn,
        };
        const finalBuilt = buildDetailResponse(
          {
            ...baseFor,
            items: fitted.items as typeof built.items,
          },
          snapshot,
          {},
        ) as Extract<ReturnType<typeof buildDetailResponse>, { summary: unknown }>;
        const payload = {
          ...basePayload(finalBuilt.items, fitted.hasMoreBefore, fitted.before, fitted.partialTurn),
          summary: finalBuilt.summary,
          ...(finalBuilt.tasks !== undefined ? { tasks: finalBuilt.tasks } : {}),
          ...(finalBuilt.tasksStale ? { tasksStale: true } : {}),
          bounded,
        };
        const bytes = Buffer.byteLength(JSON.stringify(payload));
        if (bytes > TAIL_FRAME_MAX_BYTES) return false;
        logBounded(
          'bounded',
          reason,
          detail,
          bytes,
          fitted.items.length,
          fitted.truncatedItems.length,
          fitted.partialTurn,
          fitted.hasMoreBefore,
        );
        if (res.headersSent || res.writableEnded) return true;
        await sendJson(req, res, payload);
        return true;
      };
      try {
        result = await fetchSessionTail(id, {
          acceptMetadataPartial,
          capture,
          window,
          priority: true,
          ...(boundedKnown ? { known: boundedKnown } : {}),
        });
      } catch {
        if (!boundedRequested) return next();
        await sendUnavailable(422, 'unavailable', 'parse-failed', { detail: 'fetch-failed' });
        return;
      }
      if (result.kind !== 'tail') {
        if (!boundedRequested) return next();
        if (result.kind === 'busy') {
          await sendUnavailable(503, 'transient', 'budget', { detail: 'tail-lane-busy', retryAfterMs: 250 });
          return;
        }
        if (result.kind === 'current') {
          const payload = {
            sessionId: id,
            epoch: result.contentOrder.epoch,
            stateOrder: result.stateOrder,
            contentOrder: result.contentOrder,
            metaVersion: result.metaVersion,
            unchanged: true,
            bounded: {
              outcome: 'current',
              reason: 'none',
              stateOrder: result.stateOrder,
              epoch: result.contentOrder.epoch,
            },
          };
          const bytes = Buffer.byteLength(JSON.stringify(payload));
          logBounded('current', 'none', undefined, bytes, 0, 0, false, false);
          if (res.headersSent || res.writableEnded) return;
          await sendJson(req, res, payload);
          return;
        }
        const scope = result.scope ?? skipScopeFor(result.reason, result.detail);
        const epoch = result.releaseOrder.epoch || currentDetailEpoch() || '';
        if (result.reason === 'hidden') {
          const payload = {
            sessionId: id,
            epoch,
            stateOrder: result.stateOrder,
            unchanged: true,
            bounded: {
              outcome: 'hidden',
              reason: 'hidden',
              ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
              stateOrder: result.stateOrder,
              epoch,
            },
          };
          const bytes = Buffer.byteLength(JSON.stringify(payload));
          logBounded('hidden', 'hidden', result.detail, bytes, 0, 0, false, false);
          if (res.headersSent || res.writableEnded) return;
          await sendJson(req, res, payload);
          return;
        }
        if (scope === 'transient') {
          await sendUnavailable(503, 'transient', result.reason, {
            ...(result.detail ? { detail: result.detail } : {}),
            retryAfterMs: result.retryAfterMs ?? retryAfterMsFor(result.reason) ?? 250,
          });
          return;
        }
        if (scope === 'session' && (await sendBoundedProjection(result.reason, result.detail))) return;
        await sendUnavailable(422, 'unavailable', result.reason, {
          ...(result.detail ? { detail: result.detail } : {}),
          ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
        });
        return;
      }
      const frame = result.frame;
      const snapshot = frame.snapshot ?? capture().snapshot;
      const base = {
        summary: frame.tail.summary ?? listedTranscript(id) ?? sessionOriginSummary(id, snapshot.state)!,
        turns: frame.tail.turns,
        branches: frame.tail.branches,
        tasks: frame.tail.tasks,
        historyTruncated: frame.tail.historyTruncated === true,
      };
      const needsResumes =
        base.tasks?.some((task) => task.status === 'running' && task.taskType === 'local_agent') === true;
      const built = buildDetailResponse(
        {
          summary: base.summary,
          ...(base.turns ? { turns: base.turns } : {}),
          ...(base.branches ? { branches: base.branches } : {}),
          ...(base.tasks ? { tasks: base.tasks } : {}),
          ...(base.historyTruncated ? { historyTruncated: true } : {}),
          items: frame.tail.items,
        },
        snapshot,
        {},
        needsResumes ? await sessionResumeTimesAsync(id) : undefined,
      ) as Extract<ReturnType<typeof buildDetailResponse>, { summary: unknown }>;
      const detailSummary = built.summary;
      const external = detailSummary.running === true && detailSummary.runningSource !== 'hermit';
      let lastTurnId: string | null = null;
      if (external) {
        for (let i = frame.tail.items.length - 1; i >= 0; i -= 1) {
          const tid = (frame.tail.items[i] as { turnId?: unknown }).turnId;
          if (typeof tid === 'string' && tid) {
            lastTurnId = tid;
            break;
          }
        }
      }
      const updatedItems = frame.tail.updatedItems?.map((item) => transformDetailItem(item, external, lastTurnId));
      const responseTasks = frame.tasksComplete ? (frame.tasks ?? []) : frame.tasks;
      const payload: Record<string, unknown> = {
        summary: detailSummary,
        items: built.items,
        ...(frame.tail.turns ? { turns: frame.tail.turns } : {}),
        ...(frame.tail.branches ? { branches: frame.tail.branches } : {}),
        ...(responseTasks !== undefined ? { tasks: responseTasks } : {}),
        ...(frame.tasksStale ? { tasksStale: true } : {}),
        tasksComplete: frame.tasksComplete,
        hasMoreBefore: frame.tail.hasMoreBefore === true,
        before: frame.tail.before ?? null,
        ...(frame.tail.historyTruncated ? { historyTruncated: true } : {}),
        ...(updatedItems && updatedItems.length > 0 && frame.updatedItemsComplete ? { updatedItems } : {}),
        updatedItemsComplete: frame.updatedItemsComplete,
        ...(frame.metaVersion ? { metaVersion: frame.metaVersion } : {}),
        contentOrder: frame.contentOrder,
        stateOrder: frame.stateOrder,
        metadataComplete: frame.metadataComplete,
        ...(frame.metadataPartial ? { metadataPartial: true } : {}),
        ...(frame.metadataOmitted ? { metadataOmitted: frame.metadataOmitted } : {}),
      };
      if (boundedRequested) {
        payload.bounded = {
          outcome: 'bounded',
          reason: 'none',
          hasMoreBefore: frame.tail.hasMoreBefore === true,
          before: frame.tail.before ?? null,
          contentOrder: frame.contentOrder,
          metaVersion: frame.metaVersion,
          stateOrder: frame.stateOrder,
          epoch: frame.contentOrder.epoch,
        };
      }
      const payloadBytes = Buffer.byteLength(JSON.stringify(payload));
      if (payloadBytes > TAIL_FRAME_MAX_BYTES) {
        if (!boundedRequested) return next();
        // A normal tail that crossed the cap once bounded metadata was added:
        // fall through to the bounded projection instead of the old page.
        if (await sendBoundedProjection('oversized', 'frame-bytes')) return;
        await sendUnavailable(422, 'unavailable', 'oversized', { detail: 'frame-bytes' });
        return;
      }
      if (boundedRequested) {
        logBounded(
          'bounded',
          'none',
          undefined,
          payloadBytes,
          built.items.length,
          0,
          false,
          frame.tail.hasMoreBefore === true,
        );
      }
      if (res.headersSent || res.writableEnded) return;
      await sendJson(req, res, payload);
    })();
  });

  /**
   * Independent session state snapshot (`GET /api/sessions/:id/state?since=`).
   * Built from the dynamic snapshot + list/persisted summary base + task
   * inventory, never from the content tail projection. Same-epoch `since` at
   * or after the current order returns `unchanged: true` without a big frame.
   */
  router.get(
    '/sessions/:id/state',
    asyncRoute(async (req, res) => {
      const id = req.params.id;
      await refreshTurnDurations();
      const state = getSessionState(id);
      const listed = listedTranscript(id);
      const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
      const baseSummary = listed ?? origin;
      const file = deps.transcript.transcriptFile?.(id) ?? null;
      if (!baseSummary && !file) {
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      const captured = captureDynamicSnapshotWithOrder(
        id,
        deps.runManager,
        prompts,
        listed !== null,
        { state },
        deps.controls,
      );
      const epoch = captured.stateOrder.epoch;
      const sinceRaw = typeof req.query.since === 'string' ? req.query.since : null;
      let since: unknown = null;
      if (sinceRaw) {
        try {
          since = JSON.parse(sinceRaw);
        } catch {
          const parts = sinceRaw.split(':');
          if (parts.length === 3) {
            const ms = Number(parts[1]);
            const seq = Number(parts[2]);
            since = { epoch: parts[0], ms, seq };
          }
        }
      }
      const gap = consumeStateGap(id);
      if (isOrder(since) && since.epoch === epoch && compareOrder(since, captured.stateOrder)! >= 0) {
        diagnosticsLog.info('session_state_refetch', {
          sessionId: id,
          reason: 'http',
          stateOrderBefore: `${since.epoch}:${since.ms}:${since.seq}`,
          stateOrderAfter: `${epoch}:${captured.stateOrder.ms}:${captured.stateOrder.seq}`,
          result: 'unchanged',
        });
        return sendJson(req, res, {
          sessionId: id,
          epoch,
          stateOrder: captured.stateOrder,
          unchanged: true,
          tasksComplete: false,
          ...(gap ? { stateGap: true } : {}),
        });
      }
      const built = buildIndependentStateFrame({
        sessionId: id,
        captured,
        baseSummary,
        stateGap: gap,
      });
      if (built.kind === 'base-oversized') {
        diagnosticsLog.warn('session_state_refetch', {
          sessionId: id,
          reason: 'http',
          result: 'base-oversized',
          bytes: built.bytes,
        });
        return sendError(res, 503, 'session_state_unavailable', 'session state snapshot unavailable');
      }
      const snapshot = {
        sessionId: id,
        epoch: built.frame.epoch,
        stateOrder: built.frame.stateOrder,
        ...(built.frame.summary ? { summary: built.frame.summary } : {}),
        ...(built.frame.tasks !== undefined ? { tasks: built.frame.tasks } : {}),
        ...(built.frame.tasksStale ? { tasksStale: true } : {}),
        tasksComplete: built.frame.tasksComplete,
        ...(built.frame.turnState ? { turnState: built.frame.turnState } : {}),
        ...(built.frame.stateGap ? { stateGap: true } : {}),
        ...(built.frame.stateStale ? { stateStale: true } : {}),
        ...(built.frame.metaVersion ? { metaVersion: built.frame.metaVersion } : {}),
        ...(built.frame.contentOrder ? { contentOrder: built.frame.contentOrder } : {}),
      };
      diagnosticsLog.info('session_state_refetch', {
        sessionId: id,
        reason: 'http',
        stateOrderBefore: isOrder(since) ? `${since.epoch}:${since.ms}:${since.seq}` : null,
        stateOrderAfter: `${epoch}:${built.frame.stateOrder.ms}:${built.frame.stateOrder.seq}`,
        result: built.frame.stateStale ? 'stale' : 'snapshot',
      });
      await sendJson(req, res, snapshot);
    }),
  );

  /**
   * Bounded slice reader for one item's full content (used by the truncated
   * item "load full content" action). Returns sequential chunks of the item's
   * serialized JSON so one response never exceeds the frame cap; the client
   * reassembles and parses them.
   */
  router.get(
    '/sessions/:id/items/:itemId',
    asyncRoute(async (req, res) => {
      const id = req.params.id;
      const itemId = req.params.itemId;
      const view = readModelTail(id) ?? (await loadModelTail(id));
      let item: unknown = view?.tail.items.find((entry) => entry.id === itemId) ?? null;
      if (!item) {
        const pool = deps.interactivePool;
        if (pool) {
          const state = getSessionState(id);
          const listed = listedTranscript(id) !== null;
          const file = deps.transcript.transcriptFile?.(id) ?? null;
          if (file || state.origin === 'run') {
            const captured = captureDynamicSnapshotWithOrder(
              id,
              deps.runManager,
              prompts,
              listed,
              { state },
              deps.controls,
            );
            const backend = captured.snapshot.recordedBackend ?? backendOfSession(id) ?? 'claude-code';
            const originNotListed = !listed && state.origin === 'run';
            const originSummary = originNotListed ? sessionOriginSummary(id, state) : null;
            const detail = (await pool.detail({
              sessionId: id,
              file: originNotListed ? null : file,
              backend,
              snapshot: captured.snapshot,
              query: {},
              ...(originNotListed && originSummary
                ? { emptyBase: { summary: originSummary, items: [], turns: [] } }
                : {}),
              includeSubagents: !originNotListed && backend === 'claude-code',
              turnDurations: readTurnDurations(id),
            })) as SessionDetail | null;
            item = detail?.items.find((entry) => entry.id === itemId) ?? null;
          }
        } else {
          const detail = deps.transcript.getSession(id);
          item = detail?.items.find((entry) => entry.id === itemId) ?? null;
        }
      }
      if (!item) return sendError(res, 404, 'session_missing', 'item not found');
      const serialized = JSON.stringify(item);
      if (Buffer.byteLength(serialized) > 32 * 1024 * 1024) {
        return sendError(res, 413, 'session_item_too_large', 'item exceeds the bounded slice limit');
      }
      const rawOffset = typeof req.query.slice === 'string' ? Number(req.query.slice) : 0;
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.trunc(rawOffset) : 0;
      const maxBytesRaw = typeof req.query.maxBytes === 'string' ? Number(req.query.maxBytes) : null;
      const maxBytes =
        maxBytesRaw !== null && Number.isFinite(maxBytesRaw)
          ? Math.min(TAIL_FRAME_MAX_BYTES - 512, Math.max(1024, Math.trunc(maxBytesRaw)))
          : TAIL_FRAME_MAX_BYTES - 512;
      if (offset > serialized.length) {
        return sendError(res, 400, 'request_malformed', 'slice offset out of range');
      }
      const overhead = 256;
      let end = Math.min(serialized.length, offset + Math.max(1, maxBytes - overhead));
      // Avoid cutting a surrogate pair in half.
      if (end < serialized.length) {
        const code = serialized.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff && end > offset) end -= 1;
      }
      // Shrink the chunk until the response fits the byte cap (multi-byte text).
      let chunk = serialized.slice(offset, end);
      const build = (text: string) => ({
        itemId,
        offset,
        nextOffset: offset + text.length,
        totalChars: serialized.length,
        done: offset + text.length >= serialized.length,
        chunk: text,
      });
      while (Buffer.byteLength(JSON.stringify(build(chunk))) > maxBytes && chunk.length > 1) {
        chunk = chunk.slice(0, Math.max(1, Math.floor(chunk.length * 0.8)));
      }
      if (Buffer.byteLength(JSON.stringify(build(chunk))) > maxBytes) {
        return sendError(res, 413, 'session_item_too_large', 'item slice exceeds the response cap');
      }
      await sendJson(req, res, build(chunk));
    }),
  );

  /**
   * Production detail path: the request-start dynamic snapshot and query go to
   * the interactive worker, which parses/merges/paginates and returns only the
   * final summary plus the requested slice. The main thread performs no
   * transcript parse and no second merge. Tests without a pool keep the legacy
   * synchronous handler below.
   */
  router.get('/sessions/:id', (req, res, next) => {
    const pool = deps.interactivePool;
    if (!pool) return next();
    const id = req.params.id;
    const abort = new AbortController();
    const onAbort = (): void => {
      if (!res.writableEnded) abort.abort();
    };
    req.on('aborted', onAbort);
    res.on('close', onAbort);
    const cleanup = (): void => {
      req.off('aborted', onAbort);
      res.off('close', onAbort);
    };
    void (async () => {
      await refreshTurnDurations();
      const state = getSessionState(id);
      const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
      const listed = listedTranscript(id) !== null;
      const file = deps.transcript.transcriptFile?.(id) ?? null;
      const originNotListed = origin !== null && !listed;
      if (!originNotListed && !file) {
        cleanup();
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      const captured = captureDynamicSnapshotWithOrder(id, deps.runManager, prompts, listed, { state }, deps.controls);
      const snapshot = captured.snapshot;
      const backend = snapshot.recordedBackend ?? backendOfSession(id) ?? 'claude-code';
      // One authoritative read for this request: the pre-parse ETag check and
      // the worker payload (and its final ETag) share this same map.
      const turnDurations = readTurnDurations(id);
      const displayTitle = backend === 'codex' ? codexPoolDisplayTitle(id) : undefined;
      const explicitTailFallback = req.query.tail === '1';
      const query = {
        after: typeof req.query.after === 'string' && req.query.after ? req.query.after : null,
        before: typeof req.query.before === 'string' ? req.query.before : null,
        around: typeof req.query.around === 'string' ? req.query.around : null,
        limit:
          explicitTailFallback && typeof req.query.limit !== 'string'
            ? String(TAIL_LIMIT)
            : typeof req.query.limit === 'string'
              ? req.query.limit
              : null,
        maxBytes:
          explicitTailFallback && typeof req.query.maxBytes !== 'string'
            ? String(TAIL_MAX_BYTES)
            : typeof req.query.maxBytes === 'string'
              ? req.query.maxBytes
              : null,
      };
      const pageQuery = resolvePageQuery(query as Record<string, unknown>);
      const fullLegacy =
        !query.after &&
        pageQuery.before === null &&
        pageQuery.around === null &&
        pageQuery.limit === null &&
        pageQuery.maxBytes === null;
      const input = {
        sessionId: id,
        file: originNotListed ? null : file,
        backend,
        snapshot,
        query,
        emptyBase: originNotListed ? { summary: origin, items: [], turns: [] } : undefined,
        includeSubagents: !originNotListed && backend === 'claude-code',
        turnDurations,
        ...(displayTitle !== undefined ? { displayTitle } : {}),
        signal: abort.signal,
      };
      try {
        if (fullLegacy) {
          // Revalidate from the pre-parse fingerprint so an unchanged client
          // gets a 304 without dispatching a worker parse or serialization.
          const etag = detailEtagFromSnapshot(input, await captureDetailEtagSnapshotAsync(input));
          res.setHeader('ETag', etag);
          res.vary('Accept-Encoding');
          if (req.fresh) {
            cleanup();
            res.status(304).end();
            return;
          }
          res.removeHeader('ETag');
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              // A transcript_changed retry must not reuse the stale ETag from
              // the failed attempt; the worker also recomputes the final ETag
              // from the parsed snapshot and reports it in stream_meta.
              const attemptEtag = attempt === 0 ? etag : await detailEtagForAsync(input);
              await pool.detailStream(
                { ...input, etag: attemptEtag },
                {
                  onMeta: async (meta) => {
                    if (res.headersSent || res.writableEnded || res.destroyed) return null;
                    res.setHeader('ETag', meta.etag || attemptEtag);
                    res.vary('Accept-Encoding');
                    if (req.fresh) {
                      res.status(304).end();
                      return null;
                    }
                    const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
                    const gzip = acceptsGzip;
                    if (gzip) res.setHeader('Content-Encoding', 'gzip');
                    res.status(200).type('json');
                    return { gzip };
                  },
                  onChunk: async (chunk) => {
                    if (res.destroyed || abort.signal.aborted) {
                      throw new InteractiveCanceledError();
                    }
                    if (res.write(chunk)) return;
                    try {
                      await waitForDrain(res, abort.signal);
                    } catch {
                      throw new InteractiveCanceledError();
                    }
                  },
                },
              );
              cleanup();
              if (!res.writableEnded && !res.destroyed) res.end();
              return;
            } catch (error) {
              if (
                !res.headersSent &&
                error instanceof InteractiveJobError &&
                error.code === 'transcript_changed' &&
                attempt === 0
              ) {
                continue;
              }
              throw error;
            }
          }
          return;
        }
        let response: unknown = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const attemptDurations = readTurnDurations(id);
            const attemptInput = { ...input, turnDurations: attemptDurations };
            const beforeInputs =
              !originNotListed && file
                ? await transcriptVersionInputsAsync({
                    file,
                    sessionId: id,
                    parserVersion: parserVersionFor(backend),
                    turnDurations: attemptDurations,
                  })
                : null;
            const candidate = await pool.detail(
              beforeInputs
                ? {
                    ...attemptInput,
                    versionInputs: {
                      fileIdentity: beforeInputs.fileIdentity,
                      subagentsDigest: beforeInputs.subagentsDigest ?? '',
                    },
                  }
                : attemptInput,
            );
            if (!candidate) {
              response = null;
              break;
            }
            if (beforeInputs) {
              const afterInputs = await transcriptVersionInputsAsync({
                file,
                sessionId: id,
                parserVersion: parserVersionFor(backend),
                turnDurations: readTurnDurations(id),
              });
              if (
                afterInputs.fileIdentity !== beforeInputs.fileIdentity ||
                afterInputs.subagentsDigest !== beforeInputs.subagentsDigest ||
                afterInputs.turnDurationsDigest !== beforeInputs.turnDurationsDigest
              ) {
                if (attempt < 2) continue;
                sendError(res, 409, 'transcript_changed', 'transcript changed while reading detail');
                return;
              }
              const version = getDetailVersions().registerCurrent(id, beforeInputs);
              response = {
                ...(candidate as Record<string, unknown>),
                metaVersion: version.metaVersion,
                contentOrder: version.contentOrder,
                stateOrder: captured.stateOrder,
                metadataComplete: true,
                tasksComplete: true,
              };
            } else {
              response = candidate;
            }
            break;
          } catch (error) {
            if (error instanceof InteractiveJobError && error.code === 'transcript_changed' && attempt < 2) continue;
            throw error;
          }
        }
        cleanup();
        if (res.headersSent || res.writableEnded) return;
        if (!response) return sendError(res, 404, 'session_missing', 'session not found');
        await sendJson(req, res, response);
      } catch (error) {
        cleanup();
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          return;
        }
        if (res.writableEnded) return;
        if (sendInteractiveError(res, error)) return;
        sendError(
          res,
          500,
          'transcript_read_failed',
          error instanceof Error ? error.message : 'transcript read failed',
        );
      }
    })();
  });

  /**
   * Read-only whole-session outline: visible user messages on the active branch.
   * It is derived in the interactive worker (compact index when available) and
   * never enters the tail frame/broadcast or persisted state. Pages are packed
   * newest-to-oldest into a hard 64 KiB JSON budget; `outlineVersion` is a
   * digest of the user entries only, so streaming assistant output and
   * `contentOrder` never invalidate it.
   */
  router.get('/sessions/:id/outline', (req, res) => {
    const pool = deps.interactivePool;
    const id = req.params.id;
    const rawLimit = req.query.limit;
    if (rawLimit !== undefined && typeof rawLimit !== 'string') {
      return sendError(res, 400, 'request_malformed', 'limit 格式非法');
    }
    let limit: number | undefined;
    if (typeof rawLimit === 'string' && rawLimit.length > 0) {
      if (!/^\d+$/.test(rawLimit)) return sendError(res, 400, 'request_malformed', 'limit 格式非法');
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return sendError(res, 400, 'request_malformed', 'limit 格式非法');
      }
      limit = Math.min(OUTLINE_PAGE_LIMIT_MAX, parsed);
    }
    const rawCursor = req.query.cursor;
    if (rawCursor !== undefined && typeof rawCursor !== 'string') {
      return sendError(res, 400, 'request_malformed', 'cursor 格式非法');
    }
    const cursor = typeof rawCursor === 'string' && rawCursor.length > 0 ? rawCursor : null;
    const ifNoneMatchHeader = req.headers['if-none-match'];
    const ifNoneMatch = typeof ifNoneMatchHeader === 'string' ? ifNoneMatchHeader : null;
    const respond = (projection: OutlineProjection): void => {
      const result = buildOutlinePage({
        sessionId: id,
        projection,
        ...(limit !== undefined ? { limit } : {}),
        cursor,
        ifNoneMatch,
      });
      res.setHeader('ETag', outlineEtag(projection.outlineVersion));
      res.vary('Accept-Encoding');
      if (result.status === 304) {
        res.status(304).end();
        return;
      }
      res.type('json').send(JSON.stringify(result.body));
    };

    if (!pool) {
      const stored = deps.transcript.getSession(id);
      const state = getSessionState(id);
      const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
      const listedStored = stored && (origin === null || listedTranscript(id) !== null) ? stored : null;
      if (!listedStored && !origin) return sendError(res, 404, 'session_missing', 'session not found');
      const backend = listedStored
        ? (state.backend ?? backendOfSession(id) ?? 'claude-code')
        : (state.backend ?? 'claude-code');
      const nativeGoalControl = harnessForBackend(backend)?.goalControl === 'native';
      const projection = listedStored
        ? buildOutlineProjection(backend, listedStored.items, { nativeGoalControl })
        : emptyOutlineProjection(backend);
      return respond(projection);
    }

    const abort = bindAbort(req, res);
    void (async () => {
      try {
        const state = getSessionState(id);
        const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
        const listed = listedTranscript(id) !== null;
        const file = deps.transcript.transcriptFile?.(id) ?? null;
        const originNotListed = origin !== null && !listed;
        if (!originNotListed && !file) {
          abort.cleanup();
          return sendError(res, 404, 'session_missing', 'session not found');
        }
        const backend = state.backend ?? backendOfSession(id) ?? 'claude-code';
        const nativeGoalControl = harnessForBackend(backend)?.goalControl === 'native';
        const fileIdentity = originNotListed || !file ? 'origin' : await transcriptFileVersionAsync(file);
        const storageKey = JSON.stringify([backend, nativeGoalControl, fileIdentity, originNotListed]);
        let projection = outlineCache.get(id, storageKey);
        if (!projection) {
          projection = await pool.outline({
            sessionId: id,
            file: originNotListed ? null : file,
            backend,
            ...(originNotListed && origin ? { emptyBase: { summary: origin, items: [], turns: [] } } : {}),
            ...(nativeGoalControl ? { nativeGoalControl: true } : {}),
            fileIdentity,
            signal: abort.signal,
          });
          if (!projection) {
            abort.cleanup();
            if (res.headersSent || res.writableEnded || res.destroyed) return;
            return sendError(res, 404, 'session_missing', 'session not found');
          }
          outlineCache.set(id, storageKey, projection);
        }
        abort.cleanup();
        if (res.headersSent || res.writableEnded || res.destroyed) return;
        respond(projection);
      } catch (error) {
        abort.cleanup();
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          return;
        }
        if (res.writableEnded || res.destroyed) return;
        if (sendInteractiveError(res, error)) return;
        diagnosticsLog.warn('outline_read_failed', {
          sessionId: id,
          code: 'transcript_read_failed',
        });
        sendError(
          res,
          500,
          'transcript_read_failed',
          error instanceof Error ? error.message : 'transcript read failed',
        );
      }
    })();
  });

  router.get(
    '/sessions/:id',
    asyncRoute(async (req, res) => {
      const stored = deps.transcript.getSession(req.params.id);
      const state = getSessionState(req.params.id);
      const origin = state.origin === 'run' ? sessionOriginSummary(req.params.id, state) : null;
      // A run-created session can be opened before its transcript enters the
      // read model's list. Use the same source as GET /sessions: a transcript
      // that is listed wins; while it is filtered out (control rows only, or no
      // file yet) the origin record supplies the summary and an empty body. A
      // non-origin session keeps the old parse-on-demand behavior.
      const listedStored = stored && (origin === null || listedTranscript(req.params.id) !== null) ? stored : null;
      const detail = listedStored
        ? await withSubagentChangesAsync(req.params.id, listedStored)
        : origin
          ? { summary: origin, items: [], turns: [] }
          : stored
            ? await withSubagentChangesAsync(req.params.id, stored)
            : null;
      if (!detail) return sendError(res, 404, 'session_missing', 'session not found');
      const summary = mergeSummary(
        detail.summary,
        state,
        deps.runManager.isWorking(req.params.id),
        deps.runManager.isRunning(req.params.id),
        prompts,
        deps.runManager.sessionActivity(req.params.id),
        deps.controls,
      );
      const live = sessionIsLive(req.params.id, deps.runManager);
      // Reading the parent transcript is only worth it when a running agent task
      // could be owned by a resume rather than its original launch.
      const needsResumes =
        detail.tasks?.some((task) => task.status === 'running' && task.taskType === 'local_agent') === true;
      const tasks = settleStaleTasks(detail.tasks, {
        alive: live,
        ownerStartedAt: sessionOwnerStartedAt(req.params.id, deps.runManager),
        ...(needsResumes ? { resumedAt: await sessionResumeTimesAsync(req.params.id) } : {}),
      });
      const taskView = sessionTaskView(req.params.id, tasks, deps.runManager);
      const sessionTasks = taskView.tasks;
      const tasksStale = taskView.tasksStale;
      // The cursor item keeps changing under the client: a tool result folds
      // into the assistant item it belongs to, and an external turn's pending
      // tool flips to running. Both leave the item id alone, so a delta that
      // starts after the cursor would never carry the change. Re-send it and let
      // the client replace by id.
      const externalTurn = summary.running === true && summary.runningSource !== 'hermit';
      const items = withoutInternalRaw(externalTurn ? markPendingToolsRunning(detail.items) : detail.items);
      const after = typeof req.query.after === 'string' && req.query.after ? req.query.after : null;
      if (after) {
        const index = items.findIndex((item) => item.id === after);
        // The transcript now keeps every compaction era, so a compaction only
        // appends rows and the client's window stays valid. A cursor that is
        // gone (rewind, branch switch) is the remaining reason to start over.
        if (index < 0) {
          const reset: SessionDetailDelta = {
            summary,
            after: null,
            items: [],
            branches: detail.branches ?? [],
            reset: true,
          };
          void sendJson(req, res, reset);
          return;
        }
        const delta: SessionDetailDelta = {
          summary,
          after,
          items: items.slice(index),
          ...(detail.turns ? { turns: detail.turns } : {}),
          // Always sent: clients replace the whole task list each delta.
          tasks: sessionTasks ?? [],
          tasksStale,
          // Always send the array: an empty one clears a branch badge that the
          // server no longer reports (the client merges by replacement).
          branches: detail.branches ?? [],
        };
        // Rows whose content changed in place; see `mutatedItems`.
        const updated = mutatedItems(items, index);
        if (updated.length > 0) delta.updatedItems = updated;
        void sendJson(req, res, delta);
        return;
      }
      const pageQuery = resolvePageQuery(req.query);
      if (pageQuery.before || pageQuery.limit !== null || pageQuery.maxBytes !== null) {
        // A cursor the transcript no longer has (a branch switch) makes the
        // prefix the client holds unusable; `sessionPage` reports that as reset.
        const page = sessionPage(items, pageQuery);
        const payload: SessionDetail = {
          summary,
          items: page.items,
          ...(detail.turns ? { turns: detail.turns } : {}),
          ...(sessionTasks ? { tasks: sessionTasks } : {}),
          ...(tasksStale ? { tasksStale: true } : {}),
          branches: detail.branches ?? [],
          ...(detail.historyTruncated ? { historyTruncated: true } : {}),
          ...(page.reset ? { reset: true } : { hasMoreBefore: page.hasMoreBefore, before: page.before }),
        };
        void sendJson(req, res, payload);
        return;
      }
      const payload: SessionDetail = {
        summary,
        items,
        ...(detail.turns ? { turns: detail.turns } : {}),
        ...(sessionTasks ? { tasks: sessionTasks } : {}),
        ...(tasksStale ? { tasksStale: true } : {}),
        branches: detail.branches ?? [],
        ...(detail.historyTruncated ? { historyTruncated: true } : {}),
      };
      void sendJson(req, res, payload);
    }),
  );

  /**
   * The runtime's current goal. A goal outlives the run that set it but not
   * the window that watched its events, so a refreshed page has to ask the
   * runtime; the rollout only records the snapshots the runtime wrote into the
   * conversation. `thread/goal/get` is a plain read, safe while another
   * process owns the thread, and a missing runtime or an old server simply
   * means no bar — never a failed page.
   */
  router.get(
    '/sessions/:id/goal',
    asyncRoute<{ id: string }>(async (req, res) => {
      if (!sessionKnown(req.params.id)) {
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      const harness = harnessForBackend(backendOfSession(req.params.id) ?? 'claude-code');
      // The harness declares whether it keeps a goal outside the conversation.
      // A read failure is not an empty goal: the client must keep the bar it
      // has instead of overwriting it with a null it cannot retry.
      if (harness?.goalControl !== 'native' || !harness.readGoal) {
        return res.json({ goal: null, native: false });
      }
      try {
        res.json({ goal: await harness.readGoal(req.params.id), native: true });
      } catch (error) {
        console.warn('[goal] 读取运行时目标失败:', errorMessage(error));
        sendError(res, 502, 'internal_error', 'could not read the runtime goal');
      }
    }),
  );

  /**
   * The raw row behind one internal event, read by the physical line number the
   * parser stamped. The client asks for it when the reader opens the
   * disclosure, so a transcript's bookkeeping rows never ride along with the
   * detail payload. The session id is checked first; the caller can only name a
   * row inside that session's own file.
   */
  router.get(
    '/sessions/:id/internal/:line',
    asyncRoute<{ id: string; line: string }>(async (req, res) => {
      if (!sessionKnown(req.params.id)) {
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      const file = deps.transcript.transcriptFile?.(req.params.id) ?? null;
      if (!file) return sendError(res, 404, 'session_missing', 'session not found');
      const line = Number(req.params.line);
      if (!Number.isInteger(line) || line < 0) {
        return sendError(res, 400, 'request_malformed', 'line must be a non-negative integer');
      }
      const pool = deps.interactivePool;
      if (pool) {
        const abort = bindAbort(req, res);
        try {
          const result = await pool.line({ sessionId: req.params.id, file, line, signal: abort.signal });
          if (!result) return sendError(res, 404, 'row_missing', 'row not found');
          res.json({ raw: result.raw });
        } catch (error) {
          if (sendInteractiveError(res, error)) return;
          return sendError(
            res,
            502,
            'transcript_job_failed',
            error instanceof Error ? error.message : 'line read failed',
          );
        } finally {
          abort.cleanup();
        }
        return;
      }
      const row = await readTranscriptRow(file, line);
      if (!row) return sendError(res, 404, 'row_missing', 'row not found');
      let raw: string;
      try {
        raw = JSON.stringify(row, null, 2);
      } catch {
        return sendError(res, 404, 'row_missing', 'row not found');
      }
      res.json({ raw: raw.length > INTERNAL_RAW_LIMIT ? `${raw.slice(0, INTERNAL_RAW_LIMIT)}\n…` : raw });
    }),
  );

  router.post(
    '/sessions/:id/control',
    asyncRoute<{ id: string }>(async (req, res) => {
      const controls = deps.controls;
      if (!controls) return sendError(res, 500, 'internal_error', '会话占用控制不可用');
      const action = req.body?.action;
      const expectedRevision = req.body?.expectedRevision;
      if ((action !== 'stop' && action !== 'release') || typeof expectedRevision !== 'string' || !expectedRevision) {
        return sendError(res, 400, 'request_malformed', 'action 或 expectedRevision 无效');
      }
      const result = await controls.controlAction(req.params.id, action, expectedRevision, requestActor(req));
      if (!result.ok) {
        if (result.code === 'session_state_unknown') return sendUnknown(res);
        const status = result.code === 'session_background_action_failed' ? 502 : 409;
        return sendError(res, status, result.code, '后台任务状态已变化或操作失败');
      }
      res.json({ ok: true, sessionId: req.params.id, control: result.control });
    }),
  );

  router.post('/sessions/:id/fork', async (req, res) => {
    const sessionId = req.params.id;
    const controls = deps.controls;
    const mode = req.body?.mode;
    const upToMessageId = typeof req.body?.upToMessageId === 'string' ? req.body.upToMessageId : undefined;
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : undefined;
    try {
      if (controls) {
        const occupancy = await controls.refreshOccupancy(sessionId);
        if (occupancy.status === 'unknown') return sendUnknown(res);
        const control = controls.current(sessionId);
        if (control) {
          if (mode !== 'safe' || upToMessageId) {
            return sendError(res, 409, 'session_controlled', '会话正在被占用，只能使用安全分叉');
          }
          const expected = req.body?.expected as { controlRevision?: unknown; forkToken?: unknown } | undefined;
          const expectedRevision = typeof expected?.controlRevision === 'string' ? expected.controlRevision : '';
          const expectedToken = typeof expected?.forkToken === 'string' ? expected.forkToken : '';
          if (!expectedRevision || !expectedToken) {
            return sendError(res, 409, 'session_controlled', '安全分叉缺少当前控制信息');
          }
          if (expectedRevision !== control.revision) {
            return sendError(res, 409, 'session_fork_changed', '会话状态已变化，请刷新后重试');
          }
          const forkState = await controls.refreshFork(sessionId);
          const fresh = controls.current(sessionId);
          const fork = fresh?.fork;
          if (!fresh || fresh.revision !== expectedRevision || !fork || fork.token !== expectedToken) {
            return sendError(res, 409, 'session_fork_changed', '分叉计划已变化，请刷新后重试');
          }
          if (fork.mode === 'none' || forkState.status === 'none') {
            return sendError(res, 409, 'session_fork_unavailable', '没有可安全分叉的已完成回合');
          }
          if (forkState.status !== 'ready') {
            return sendError(res, 409, 'session_fork_changed', '分叉计划尚未就绪，请刷新后重试');
          }
          const validated = await controls.revalidateForkPlan(sessionId);
          if (!validated.ok) {
            return sendError(res, 409, 'session_fork_changed', '会话内容已变化，请刷新后重试');
          }
          const internal: ForkPlanInternal = validated.internal;
          const result = await forkSessionAction(
            sessionId,
            {
              title,
              safe: {
                mode: internal.mode === 'full' ? 'full' : 'last-completed-turn',
                ...(internal.backend === 'codex'
                  ? { lastTurnId: internal.targetTurnId }
                  : { cutRowUuid: internal.cutRowUuid }),
                ...(internal.backend === 'codex'
                  ? {}
                  : {
                      verify: async (newSessionId: string) => {
                        const file =
                          sessionFilePath(newSessionId) ?? deps.transcript.transcriptFile?.(newSessionId) ?? null;
                        if (!file) return false;
                        return controls.verifyForkFile(file, internal, newSessionId);
                      },
                      onVerifyFailed: async (newSessionId: string) => {
                        invalidateSession(newSessionId);
                        const file =
                          sessionFilePath(newSessionId) ?? deps.transcript.transcriptFile?.(newSessionId) ?? null;
                        if (file) {
                          try {
                            await unlink(file);
                          } catch (error) {
                            console.warn('[session] 删除校验失败的分叉文件失败', errorMessage(error));
                          }
                        }
                        await controls.invalidateFork(sessionId).catch(() => undefined);
                      },
                    }),
              },
            },
            prompts,
            actionDepsFor(req, res),
          );
          deps.notifySessionsChanged([sessionId, result.sessionId]);
          res.json(result);
          return;
        }
        if (mode === 'safe') {
          return sendError(res, 409, 'session_fork_changed', '会话状态已变化，请刷新后重试');
        }
      }
      const result = await forkSessionAction(sessionId, { upToMessageId, title }, prompts, actionDepsFor(req, res));
      deps.notifySessionsChanged([sessionId, result.sessionId]);
      res.json(result);
    } catch (error) {
      if (await sendSessionActionError(res, error, sessionId, { fork: true })) return;
      if (error instanceof PromptStoreError) {
        return sendError(res, 409, error.code, error.message);
      }
      if (sendInteractiveError(res, error)) return;
      sendError(
        res,
        error instanceof CodedError ? 400 : 500,
        error instanceof CodedError ? error.code : 'session_fork_failed',
        error instanceof Error ? error.message : '分叉会话失败',
      );
    }
  });

  /**
   * Prepare the next turn for an approved Codex plan. The runtime returns the
   * prompt the next turn should open with; the client sends that prompt as an
   * ordinary run. Claude's plan approval is a card raised by the CLI and does
   * not go through here.
   */
  router.post('/sessions/:id/plan-approval', async (req, res) => {
    const markdown = typeof req.body?.markdown === 'string' ? req.body.markdown.trim() : '';
    if (!markdown) return sendError(res, 400, 'request_malformed', '计划内容不能为空');
    if (!(await guardWritable(res, req.params.id))) return;
    try {
      const result = await preparePlanApprovalAction(req.params.id, markdown, actionDepsFor(req, res));
      res.json(result);
    } catch (error) {
      if (await sendSessionActionError(res, error, req.params.id)) return;
      if (sendInteractiveError(res, error)) return;
      sendError(
        res,
        error instanceof CodedError ? 400 : 500,
        error instanceof CodedError ? error.code : 'internal_error',
        error instanceof Error ? error.message : '准备计划批准失败',
      );
    }
  });

  /**
   * Show a session's transcript in the host's file manager. The transcript
   * source resolves the path; the client never names a file, so this cannot
   * reach an arbitrary path. A live session whose jsonl is not written yet is
   * a miss, exactly as it is for every other transcript read.
   */
  router.post(
    '/sessions/:id/reveal',
    asyncRoute<{ id: string }>(async (req, res) => {
      const file = deps.transcript.transcriptFile?.(req.params.id) ?? null;
      if (!file) return sendError(res, 404, 'session_missing', 'session not found');
      try {
        await (deps.revealPath ?? revealPathInSystem)(file);
      } catch (error) {
        console.warn('[session] 无法定位会话文件:', error);
        return sendError(res, 500, 'open_failed', '无法打开或定位文件');
      }
      res.json({ ok: true });
    }),
  );

  // The CLI announces a session id at init but writes the jsonl only when the
  // prompt is delivered, so a client that already adopted the id can ask for
  // its subagents before the file exists. While a live run owns the id, the
  // missing file is that write window, not a missing session: the client
  // fetches this automatically and would otherwise toast "会话不存在" on every
  // fresh conversation. `listSubagents` answers [] (or lists agents whose
  // files already landed) when the parent transcript is absent.
  const sessionKnown = (id: string): boolean =>
    deps.transcript.hasSession(id) || deps.runManager.isRunning(id) || getSessionState(id).origin === 'run';

  /**
   * One file as a turn recorded it. The transcript's tool results are the
   * source; the working tree may have moved on since. `path` is matched
   * against the turn's own edits, so the route never reads an arbitrary file.
   */
  router.get('/sessions/:id/turn-diff', (req, res, next) => {
    const pool = deps.interactivePool;
    const id = req.params.id;
    const file = deps.transcript.transcriptFile?.(id) ?? null;
    if (!pool || !file) return next();
    const turnId = typeof req.query.turnId === 'string' ? req.query.turnId : '';
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : null;
    if (!turnId || !filePath || filePath.length > 1024 || filePath.includes('\0')) {
      return sendError(res, 400, 'request_malformed', 'turnId and path are required');
    }
    void (async () => {
      const abort = bindAbort(req, res);
      try {
        const diff = await pool.turnDiff({
          sessionId: id,
          file,
          turnId,
          filePath,
          ownedAgentId: agentId,
          signal: abort.signal,
        });
        if (!diff) return sendError(res, 404, 'diff_missing', 'no diff for this turn and file');
        res.json(diff);
      } catch (error) {
        if (sendInteractiveError(res, error)) return;
        sendError(res, 502, 'transcript_job_failed', error instanceof Error ? error.message : 'diff read failed');
      } finally {
        abort.cleanup();
      }
    })();
  });

  router.get('/sessions/:id/turn-diff', (req, res, next) => {
    void next;
    const detail = deps.transcript.getSession(req.params.id);
    if (!detail) return sendError(res, 404, 'session_missing', 'session not found');
    const turnId = typeof req.query.turnId === 'string' ? req.query.turnId : '';
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : null;
    if (!turnId || !filePath || filePath.length > 1024 || filePath.includes('\0')) {
      return sendError(res, 400, 'request_malformed', 'turnId and path are required');
    }
    try {
      const diff = turnDiffForReview(req.params.id, detail, turnId, filePath, agentId);
      if (!diff) return sendError(res, 404, 'diff_missing', 'no diff for this turn and file');
      res.json(diff);
    } catch {
      // The transcript can be replaced while reading; report it as absent
      // rather than failing the whole request.
      return sendError(res, 404, 'diff_missing', 'no diff for this turn and file');
    }
  });

  // The run that owns the session bounds which agents are still alive; the
  // parent transcript's own results and notifications say how each call
  // ended. Neither is a session-level liveness flag. The backend's provider
  // turns that into its own evidence; a runtime without subagents answers [].
  const subagentContext = (id: string) => ({
    ownerStartedAt: sessionOwnerStartedAt(id, deps.runManager),
    liveAgentIds: deps.runManager.liveAgentIds(id),
  });

  router.get('/sessions/:id/subagents', (req, res, next) => {
    const pool = deps.interactivePool;
    const id = req.params.id;
    const file = deps.transcript.transcriptFile?.(id) ?? null;
    const backend = getSessionState(id).backend ?? backendOfSession(id);
    if (!pool || !file || backend !== 'claude-code') return next();
    if (!sessionKnown(id)) {
      return sendError(res, 404, 'session_missing', 'session not found');
    }
    const context = subagentContext(id);
    const abort = bindAbort(req, res);
    void pool
      .subagents({
        sessionId: id,
        file,
        ownerStartedAt: context.ownerStartedAt,
        liveAgentIds: [...context.liveAgentIds],
        signal: abort.signal,
      })
      .then((agents) => res.json(agents))
      .catch((error) => {
        if (sendInteractiveError(res, error)) return;
        sendError(res, 502, 'transcript_job_failed', error instanceof Error ? error.message : 'subagent read failed');
      })
      .finally(() => abort.cleanup());
  });

  router.get('/sessions/:id/subagents', (req, res, next) => {
    void next;
    if (!sessionKnown(req.params.id)) {
      return sendError(res, 404, 'session_missing', 'session not found');
    }
    const provider = subagentProviderForSession(req.params.id);
    res.json(provider ? provider.list(req.params.id, subagentContext(req.params.id)) : []);
  });

  router.get('/sessions/:id/subagents/:agentId', (req, res, next) => {
    const pool = deps.interactivePool;
    const id = req.params.id;
    const file = deps.transcript.transcriptFile?.(id) ?? null;
    const backend = getSessionState(id).backend ?? backendOfSession(id);
    if (!pool || !file || backend !== 'claude-code') return next();
    if (!sessionKnown(id)) {
      return sendError(res, 404, 'session_missing', 'session not found');
    }
    const context = subagentContext(id);
    const abort = bindAbort(req, res);
    void pool
      .subagent({
        sessionId: id,
        file,
        agentId: req.params.agentId,
        ownerStartedAt: context.ownerStartedAt,
        liveAgentIds: [...context.liveAgentIds],
        signal: abort.signal,
      })
      .then((detail) => {
        if (!detail) return sendError(res, 404, 'subagent_missing', 'subagent not found');
        res.json(detail);
      })
      .catch((error) => {
        if (sendInteractiveError(res, error)) return;
        sendError(res, 502, 'transcript_job_failed', error instanceof Error ? error.message : 'subagent read failed');
      })
      .finally(() => abort.cleanup());
  });

  router.get('/sessions/:id/subagents/:agentId', (req, res, next) => {
    void next;
    if (!sessionKnown(req.params.id)) {
      return sendError(res, 404, 'session_missing', 'session not found');
    }
    const provider = subagentProviderForSession(req.params.id);
    const detail = provider ? provider.detail(req.params.id, req.params.agentId, subagentContext(req.params.id)) : null;
    if (!detail) return sendError(res, 404, 'subagent_missing', 'subagent not found');
    res.json(detail);
  });

  /**
   * One session's task inventory, the read a reconnecting client uses. A live
   * run answers from the runtime; with no run, the last persisted snapshot is
   * returned and marked stale, because the process that owned it is gone.
   */
  router.get(
    '/sessions/:id/tasks',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      if (!sessionKnown(id)) return sendError(res, 404, 'session_missing', 'session not found');
      const live = await deps.runManager.refreshTasks(id);
      const stored = readTaskInventory(id);
      const current = live ?? deps.runManager.taskSnapshot(id);
      const stale = !current && (stored?.tasks.some((task) => task.status === 'running') ?? false);
      const tasks =
        stale && stored
          ? (deps.runManager.markStaleTasks?.(stored.tasks) ?? markStaleTasks(stored.tasks))
          : (current ?? stored?.tasks ?? []);
      const inventory: TaskInventory = {
        tasks,
        stale,
        updatedAt: stored?.updatedAt ?? null,
      };
      res.json(inventory);
    }),
  );

  /**
   * The readable end of one shell or Monitor task's output, read on demand.
   * Agents, external sessions and processes that kept no output answer 404;
   * the panel says so instead of inventing a tail.
   */
  router.get(
    '/sessions/:id/tasks/:taskId/output',
    asyncRoute<{ id: string; taskId: string }>(async (req, res) => {
      const output = await deps.runManager.taskOutput(req.params.id, req.params.taskId);
      if (!output) {
        return sendError(res, 404, 'output_missing', 'output unavailable');
      }
      res.json(output);
    }),
  );

  router.patch('/sessions/:id', (req, res) => {
    const id = req.params.id;
    const title = typeof req.body?.title === 'string' ? req.body.title : '';
    if (!title.trim()) return sendError(res, 400, 'session_title_required', '标题不能为空');
    const task = enqueueSessionAction(id, async () => {
      if (!(await guardWritable(res, id))) return;
      try {
        const result = await renameSessionAction(id, title, actionDepsFor(req, res));
        const applied = applySessionTitle(id, result.title, result.backend);
        if (applied) notifySessionMetadataChanged([id]);
        else {
          try {
            deps.notifySessionsChanged([id]);
          } catch (error) {
            diagnosticsLog.warn('session_rename_notify_failed', {
              sessionId: id,
              backend: result.backend,
              error: errorMessage(error),
            });
          }
        }
        if (applied) {
          try {
            if (applied.file) {
              const info = await stat(applied.file);
              if (!attachSessionTitleKey(id, applied.token, { mtimeMs: info.mtimeMs, size: info.size })) {
                diagnosticsLog.info('session_rename_stat_stale', {
                  sessionId: id,
                  backend: result.backend,
                  result: 'stale_token',
                });
              }
            } else {
              diagnosticsLog.warn('session_rename_stat_target_missing', {
                sessionId: id,
                backend: result.backend,
                result: 'missing_target',
              });
            }
          } catch (error) {
            diagnosticsLog.warn('session_rename_stat_failed', {
              sessionId: id,
              backend: result.backend,
              result: 'stat_failed',
              error: errorMessage(error),
            });
          }
        }
        if (result.backend === 'codex') {
          try {
            await refreshCodexNames({ force: true });
          } catch (error) {
            diagnosticsLog.warn('session_rename_codex_refresh_failed', {
              sessionId: id,
              backend: result.backend,
              result: 'refresh_failed',
              error: errorMessage(error),
            });
          }
        }
        diagnosticsLog.info('session_rename', {
          sessionId: id,
          backend: result.backend,
          result: 'ok',
          applied: applied !== null,
        });
        res.json({
          ok: true,
          sessionId: result.sessionId,
          projectPath: result.projectPath,
          title: result.title,
        });
      } catch (error) {
        diagnosticsLog.warn('session_rename', {
          sessionId: id,
          backend: backendOfSession(id) ?? 'unknown',
          result: 'failed',
          ...(error instanceof CodedError ? { code: error.code } : {}),
        });
        if (await sendSessionActionError(res, error, id)) return;
        if (sendInteractiveError(res, error)) return;
        sendError(res, 400, error instanceof CodedError ? error.code : 'session_rename_failed', errorMessage(error));
      }
    });
    void task.catch((error: unknown) => {
      if (res.headersSent || res.writableEnded) return;
      diagnosticsLog.warn('session_rename', {
        sessionId: id,
        backend: backendOfSession(id) ?? 'unknown',
        result: 'failed',
      });
      sendError(res, 500, 'session_rename_failed', errorMessage(error));
    });
  });

  /**
   * Move a session to another sidebar project through its runtime's native
   * relocation. The first call may return `needs_trust`; after the user
   * confirms, the client retries with the exact directory the runtime named.
   */
  router.post('/sessions/:id/relocate', (req, res) => {
    const id = req.params.id;
    const rawProjectPath = typeof req.body?.projectPath === 'string' ? req.body.projectPath : '';
    if (!rawProjectPath.trim()) return sendError(res, 400, 'request_malformed', 'projectPath required');
    const rawTrustAccepted = req.body?.trustAccepted;
    if (rawTrustAccepted !== undefined && typeof rawTrustAccepted !== 'boolean') {
      return sendError(res, 400, 'request_malformed', 'trustAccepted must be boolean');
    }
    const trustAccepted = rawTrustAccepted === true;
    const trustedDirectory = typeof req.body?.trustedDirectory === 'string' ? req.body.trustedDirectory : '';
    if (trustAccepted && !trustedDirectory.trim()) {
      return sendError(res, 400, 'request_malformed', 'trustedDirectory required');
    }
    if (!trustAccepted && req.body?.trustedDirectory !== undefined) {
      return sendError(res, 400, 'request_malformed', 'trustedDirectory requires trustAccepted');
    }

    const task = enqueueSessionAction(id, async () => {
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const summary = mergeSessionDynamic(resolved.base, id, resolved.listed);
      const backend = summary.backend ?? getSessionState(id).backend ?? backendOfSession(id) ?? 'claude-code';
      if (!supportsFeature(backend, 'relocate')) {
        return sendError(res, 400, 'session_backend_unsupported', '这个会话的运行时不支持该操作');
      }
      const hasRuntimeSession =
        resolved.listed ||
        Boolean(deps.transcript.transcriptFile?.(id)) ||
        (!deps.interactivePool && Boolean(deps.transcript.getSession(id)));
      if (!hasRuntimeSession) return sendError(res, 404, 'session_missing', 'session not found');
      if (deps.runManager.isRunning(id)) {
        return sendError(res, 409, 'session_relocate_running', '会话正在运行，先停止再移动');
      }
      if (!(await guardWritable(res, id))) return;
      if (!deps.runManager.beginRelocation(id)) {
        return sendError(res, 409, 'session_relocate_running', '会话正在运行，先停止再移动');
      }

      try {
        const projects = deps.transcript.listProjectsAsync
          ? await deps.transcript.listProjectsAsync()
          : deps.transcript.listProjects();
        const requested = resolveUserPath(rawProjectPath);
        const requestedCanonical = await canonicalPathAsync(requested);
        let targetProject: (typeof projects)[number] | null = null;
        for (const project of projects) {
          const spellings = [project.path, ...(project.paths ?? [])];
          for (const spelling of spellings) {
            if (
              spelling === rawProjectPath ||
              spelling === requested ||
              (await canonicalPathAsync(spelling)) === requestedCanonical
            ) {
              targetProject = project;
              break;
            }
          }
          if (targetProject) break;
        }
        if (!targetProject) {
          return sendError(res, 400, 'project_not_registered', '目标项目未添加到侧栏');
        }
        const targetPath = targetProject.path;
        if (targetProject.exists === false) {
          return sendError(res, 404, 'project_missing', '目标项目目录不存在');
        }
        let targetInfo;
        try {
          targetInfo = await stat(targetPath);
        } catch {
          targetInfo = null;
        }
        if (!targetInfo?.isDirectory()) {
          return sendError(res, 404, 'project_missing', '目标项目目录不存在');
        }
        if (trustAccepted) {
          const trustedCanonical = await canonicalPathAsync(resolveUserPath(trustedDirectory));
          if (trustedCanonical !== (await canonicalPathAsync(targetPath))) {
            return sendError(res, 400, 'request_malformed', '信任目录与目标项目不一致');
          }
        }
        const group = await projectGroupPathsAsync(targetPath, [summary.projectPath]);
        if (group.has(summary.projectPath)) {
          return sendError(res, 400, 'session_relocate_same_project', '会话已经在这个项目中');
        }

        const result = await relocateSessionAction(
          id,
          targetPath,
          trustAccepted ? { trustAccepted: true, trustedDirectory } : {},
          actionDepsFor(req, res),
        );
        if (!result.ok) {
          diagnosticsLog.info('session_relocate', {
            sessionId: id,
            backend,
            targetProjectId: targetProject.id,
            result: 'needs_trust',
          });
          res.json({
            ok: false,
            status: 'needs_trust',
            directory: result.directory,
            ...(result.trustRoot ? { trustRoot: result.trustRoot } : {}),
          });
          return;
        }
        try {
          await setSessionProjectPath(id, result.projectPath);
        } catch (error) {
          diagnosticsLog.warn('session_relocate_state_failed', {
            sessionId: id,
            backend,
            error: errorMessage(error),
          });
        }
        try {
          deps.notifySessionsChanged([id]);
        } catch (error) {
          diagnosticsLog.warn('session_relocate_notify_failed', {
            sessionId: id,
            backend,
            error: errorMessage(error),
          });
        }
        try {
          await refreshReadModelSession(id);
        } catch (error) {
          diagnosticsLog.warn('session_relocate_refresh_failed', {
            sessionId: id,
            backend,
            error: errorMessage(error),
          });
        }
        diagnosticsLog.info('session_relocate', {
          sessionId: id,
          backend,
          targetProjectId: targetProject.id,
          result: 'ok',
          changed: result.changed,
        });
        res.json({
          ok: true,
          status: 'relocated',
          sessionId: id,
          projectPath: result.projectPath,
          projectId: deps.transcript.projectIdFor(result.projectPath),
        });
      } catch (error) {
        diagnosticsLog.warn('session_relocate', {
          sessionId: id,
          backend,
          result: 'failed',
          ...(error instanceof CodedError ? { code: error.code } : {}),
        });
        if (await sendSessionActionError(res, error, id)) return;
        if (sendInteractiveError(res, error)) return;
        sendError(
          res,
          error instanceof CodedError ? 400 : 500,
          error instanceof CodedError ? error.code : 'session_relocate_failed',
          errorMessage(error),
        );
      } finally {
        deps.runManager.endRelocation(id);
      }
    });
    void task.catch((error: unknown) => {
      if (res.headersSent || res.writableEnded) return;
      diagnosticsLog.warn('session_relocate', {
        sessionId: id,
        backend: backendOfSession(id) ?? 'unknown',
        result: 'failed',
      });
      sendError(res, 500, 'session_relocate_failed', errorMessage(error));
    });
  });

  router.delete(
    '/sessions/:id',
    asyncRoute<{ id: string }>(async (req, res) => {
      const sessionId = req.params.id;
      const force = req.query.force === '1' || req.query.force === 'true';
      const recordOnly = getSessionState(sessionId).origin === 'run';
      const poolMode = deps.interactivePool !== undefined;
      if (
        poolMode
          ? !deps.transcript.hasSession(sessionId) && !recordOnly
          : !deps.transcript.getSession(sessionId) && !recordOnly
      ) {
        return sendError(res, 404, 'session_missing', 'session not found');
      }
      if (!(await guardWritable(res, sessionId))) return;
      if (deps.runManager.isRunning(sessionId)) {
        if (!force) {
          return sendError(res, 409, 'session_running', '会话正在运行，先停止再删除');
        }
        deps.runManager.abortSession(sessionId);
        const idle = await deps.runManager.waitForIdle(sessionId, 30_000);
        if (!idle) return sendError(res, 409, 'session_stop_timeout', '停止运行超时，请稍后再试');
      }
      deps.interactivePool?.cancelSession(sessionId);
      try {
        const actionDeps = actionDepsFor(req, res);
        // Re-read after the run stopped: the runtime may flush its transcript
        // while winding down. Whether anything exists on disk — not whether it
        // parses — decides if the runtime still owns a file/thread to delete.
        const stored = poolMode ? null : deps.transcript.getSession(sessionId);
        const runtimeFile = deps.transcript.transcriptFile?.(sessionId) ?? null;
        // A record-only session has no runtime file to delete; only Hermit's
        // own state and binding go. With a transcript, the runtime's native
        // delete removes the transcript and Hermit's record with it.
        if (stored || runtimeFile) await deleteSessionAction(sessionId, prompts, actionDeps);
        else await deleteSessionRecord(sessionId, prompts, actionDeps);
        if (deps.runManager.clearTaskInventory) deps.runManager.clearTaskInventory(sessionId);
        else clearTaskInventory(sessionId);
        deps.runManager.releaseLiveRun?.(sessionId);
        noteUnreadCancelled(sessionId);
        clearModelTail(sessionId);
        await clearRewoundUnread(sessionId);
        // Sidebar cleanup is a config write and therefore a best-effort
        // follow-up: while config recovery is pending the transcript/record is
        // still deleted, and the stale order ids are ignored by the UI.
        let pruned = false;
        try {
          pruned = await pruneSessionFromSidebar(sessionId);
        } catch (error) {
          if (!(error instanceof ConfigRecoveryPendingError)) throw error;
        }
        const preferences = getPreferences();
        deps.broadcast({ type: 'session_deleted', sessionId });
        deps.notifySessionsChanged([sessionId]);
        if (pruned) deps.broadcast({ type: 'preferences_changed', preferences });
        res.json({ ok: true, sessionId, preferences });
      } catch (error) {
        if (await sendSessionActionError(res, error, sessionId)) return;
        if (sendInteractiveError(res, error)) return;
        sendError(res, 400, error instanceof CodedError ? error.code : 'session_delete_failed', errorMessage(error));
      }
    }),
  );

  /**
   * Repair path for a corrupt or unreadable per-session binding. Removing it
   * makes the next run behave like a legacy session with no fixed prompt
   * instead of failing every send and fork forever. The transcript is left
   * untouched.
   */
  router.delete(
    '/sessions/:id/system-prompt-binding',
    asyncRoute<{ id: string }>(async (req, res) => {
      try {
        prompts.deleteBinding(req.params.id);
        deps.notifySessionsChanged([req.params.id]);
        res.json({ ok: true, sessionId: req.params.id });
      } catch (error) {
        if (promptError(res, error)) return;
        sendError(
          res,
          400,
          'system_prompt_binding_write_failed',
          error instanceof Error ? error.message : '清除提示词绑定失败',
        );
      }
    }),
  );

  router.post(
    '/sessions/:id/pin',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const pinned = req.body?.pinned !== false;
      await setPinned(id, pinned);
      // Both directions drop the old rank: a re-pin starts at the top, and a
      // stale unpin rank cannot return on a later pin. Pinning is independent
      // of section membership: this route never edits sidebar sections. The
      // pin itself lives in session state; only the rank cleanup touches
      // config, so config recovery pending must not block pinning.
      let changed = false;
      try {
        changed = await removePinnedOrderEntry(id);
      } catch (error) {
        if (!(error instanceof ConfigRecoveryPendingError)) throw error;
      }
      const preferences = getPreferences();
      deps.notifySessionsChanged([id], { reparse: false });
      if (changed) deps.broadcast({ type: 'preferences_changed', preferences });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed), preferences });
    }),
  );

  router.post(
    '/sessions/:id/unread',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const unread = req.body?.unread !== false;
      // `at` is the mark the client is acknowledging. Only clear when it still
      // matches: a newer turn can land while the request is in flight, and
      // clearing unconditionally would swallow it. A manual "mark read" omits
      // `at` and clears whatever is there.
      const at = typeof req.body?.at === 'string' && req.body.at ? req.body.at : null;
      if (!unread && at) {
        if (await clearUnreadIfMatches(id, at)) deps.notifySessionsChanged([id], { reparse: false });
        // The clear may have lost a race with another window or a newer turn;
        // always answer with the current row, never the pre-await summary.
        return res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
      }
      const current = getSessionState(id);
      const pendingEpoch =
        typeof (req.body as { pendingEpoch?: unknown } | undefined)?.pendingEpoch === 'string'
          ? (req.body as { pendingEpoch: string }).pendingEpoch
          : undefined;
      if (!unread && pendingEpoch && (await clearUnreadIfMatches(id, at ?? '', pendingEpoch))) {
        noteUnreadCancelled(id);
        deps.notifySessionsChanged([id], { reparse: false });
        return res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
      }
      // Already in the requested state (pending counts as unread): no write,
      // no broadcast. Opening a read conversation must not wake every window.
      const alreadyUnread = !!current.unreadAt || current.unreadPending !== undefined;
      if (unread === alreadyUnread) {
        return res.json({
          ok: true,
          session: mergeSessionDynamic(resolved.base, id, resolved.listed),
          ...(current.unreadPending ? { pending: current.unreadPending } : {}),
        });
      }
      if (!unread) {
        noteUnreadCancelled(id);
        await setUnread(id, false);
      } else {
        // Manual mark: canonical content order when the session has one, else
        // a fresh state order that every subsequent response stays >= to.
        const order =
          readModelTail(id)?.contentOrder ?? captureSessionContentOrder(id) ?? getDetailVersions().nextStateOrder();
        const view = readModelTail(id) ?? (await loadModelTail(id));
        const turnId = view?.tail.lastTurnId ?? resolved.base.lastTurnId ?? null;
        await setUnread(id, true, {
          contentOrder: order,
          turnId,
          unreadEpoch: order.epoch,
        });
      }
      deps.notifySessionsChanged([id], { reparse: false });
      const after = getSessionState(id);
      res.json({
        ok: true,
        session: mergeSessionDynamic(resolved.base, id, resolved.listed),
        ...(after.unreadPending ? { pending: after.unreadPending } : {}),
        ...(after.unreadContentOrder ? { unreadContentOrder: after.unreadContentOrder } : {}),
      });
    }),
  );

  router.post(
    '/sessions/:id/waiting-ack',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const episode = typeof req.body?.episode === 'string' ? req.body.episode : '';
      if (!episode || episode.length > 256) {
        return sendError(res, 400, 'waiting_episode_invalid', 'episode 无效');
      }
      // Read the registry afresh: the acknowledgement is about the prompt that is
      // pending now, not the one the client saw before another prompt landed.
      // A stale episode is a no-op that returns the current state, so the client
      // can retry with what the server just reported.
      const external = externalSessionsFresh().get(id);
      if (external && isInteractiveWaiting(external) && externalWaitingEpisode(external) === episode) {
        await setWaitingAck(id, episode);
        deps.notifySessionsChanged([id], { reparse: false });
      }
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  router.post(
    '/sessions/:id/archive',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const archived = req.body?.archived !== false;
      await setArchived(id, archived);
      noteUnreadCancelled(id);
      if (archived) clearModelTail(id);
      deps.notifySessionsChanged([id], { reparse: !archived });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  router.post(
    '/sessions/:id/model',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const model = typeof req.body?.model === 'string' && req.body.model ? req.body.model : null;
      await setSessionModel(id, model);
      deps.notifySessionsChanged([id], { reparse: false });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  router.post(
    '/sessions/:id/effort',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const raw = req.body?.effort;
      // Each runtime has its own vocabulary: Claude Code's five, Codex's
      // catalog (which also reports `ultra` / `none`). `null` clears the
      // override; a missing key is malformed, not a silent clear.
      const backend = resolved.base.backend ?? backendOfSession(id) ?? 'claude-code';
      if (raw !== null && (raw === undefined || !effortAllowedForBackend(backend, raw))) {
        return sendError(res, 400, 'effort_level_unknown', 'effort 不是有效的推理等级');
      }
      await setSessionEffort(id, raw);
      deps.notifySessionsChanged([id], { reparse: false });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  router.post(
    '/sessions/:id/fast-mode',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const raw = req.body?.fastMode;
      if (raw !== null && typeof raw !== 'boolean') {
        return sendError(res, 400, 'fast_mode_invalid', 'fastMode 必须是布尔值或 null');
      }
      await setSessionFastMode(id, raw);
      deps.notifySessionsChanged([id], { reparse: false });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  router.post(
    '/sessions/:id/ultracode',
    asyncRoute<{ id: string }>(async (req, res) => {
      const id = req.params.id;
      const resolved = await resolveSessionSummaryBase(id, req, res);
      if (!resolved) return sendError(res, 404, 'session_missing', 'session not found');
      const raw = req.body?.ultracode;
      if (raw !== null && typeof raw !== 'boolean') {
        return sendError(res, 400, 'ultracode_invalid', 'ultracode 必须是布尔值或 null');
      }
      await setSessionUltracode(id, raw);
      deps.notifySessionsChanged([id], { reparse: false });
      res.json({ ok: true, session: mergeSessionDynamic(resolved.base, id, resolved.listed) });
    }),
  );

  // Directory picker used when adding a project. Not restricted to registered
  // projects: every request is authenticated.
  router.get(
    '/fs',
    asyncRoute(async (req, res) => {
      const raw = typeof req.query.path === 'string' ? req.query.path : HOME;
      const target = resolveUserPath(raw);
      let info;
      try {
        info = await stat(target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return sendError(res, 404, 'dir_missing', '目录不存在');
        return sendError(res, 400, 'dir_read_failed', '无法读取目录');
      }
      if (!info.isDirectory()) return sendError(res, 400, 'not_directory', '不是目录');

      let entries;
      let dirents;
      try {
        dirents = await readdir(target, { withFileTypes: true });
      } catch {
        return sendError(res, 403, 'dir_unreadable', '没有权限读取该目录');
      }
      entries = await Promise.all(
        dirents
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map(async (entry) => {
            const entryPath = path.join(target, entry.name);
            return {
              name: entry.name,
              path: entryPath,
              isGitRepo: await pathExists(path.join(entryPath, '.git')),
            };
          }),
      );
      entries.sort((a, b) => a.name.localeCompare(b.name));

      const parent = path.dirname(target);
      res.json({
        path: target,
        parent: parent === target ? null : parent,
        entries,
      });
    }),
  );

  router.use(costsRouter());
  router.use(usageRouter());
  router.use(extensionsRouter({ broadcast: deps.broadcast, transcript: deps.transcript }));
  router.use(filesRouter(deps.transcript));
  router.use(gitRouter(deps.transcript));

  return router;
}
