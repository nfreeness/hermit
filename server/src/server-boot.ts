import './bootstrap.js';
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import type { AgentBackend, ContextUsage, ServerMsg, SessionActivity } from '@hermit/protocol';
import {
  backendOfSession,
  harnessForBackend,
  readModelProfileFor,
  readPulseForSession,
  setRecordedBackendSource,
  startRunFor,
  transcripts,
} from './agent/registry.js';
// Registers Claude Code with the harness registry. Imported for its side
// effect: every backend module registers itself, so the server never keeps a
// list that could drift from the implementations.
import './claude/backend.js';
import './codex/backend.js';
import { backgroundJobsDir, getBackgroundJobsSnapshot, refreshBackgroundJobsAsync } from './claude/background-jobs.js';
import { noteSessionFileEvent } from './read-model/session-index.js';
import { SessionControlService } from './agent/session-control.js';
import { RunManager, type RunManagerCallbacks } from './agent/run-manager.js';
import type { SessionPromptBinding } from './agent/harness.js';
import { SideQuestionManager } from './agent/side-question.js';
import { transcriptRunCallbacks } from './agent/run-callbacks.js';
import { setExactSessionMetaLoader } from './agent/session-meta.js';
import { PromptStore } from './agent/system-prompts.js';
import { markCapabilitiesStale, warmAllCapabilities } from './agent/capabilities.js';
import { warmInventories } from './agent/inventory.js';
import {
  CLAUDE_CONFIG_DIR,
  CLAUDE_PROJECTS_DIR,
  CONFIG_FILE,
  DATA_DIR,
  HOST,
  KEEP_AWAKE,
  LOG_FILE,
  PORT,
  STATE_DIR,
  STOP_MARKER_FILE,
  TERMINAL_DISABLED,
  ensureStateDir,
  getPreferences,
  getToken,
  getTokenReadOnly,
  isPermissionMode,
  initializeConfigRecovery,
  inspectAndRepairConfigLocked,
  loadConfig,
  readConfigState,
  reloadTokenForWriter,
  savePreferences,
  withFileLock,
} from './config.js';
import { guardStdio } from './process/stdio.js';
import {
  externalSessions,
  externalSessionsAsync,
  externalSessionsFreshAsync,
  probeInteractiveTty,
} from './claude/session-registry.js';
import { ExternalTurnTracker } from './claude/external-turn-tracker.js';
import { watchTarget } from './claude/watch-policy.js';
import { closeCodexConnections } from './codex/connection.js';
import {
  createPendingWatchFiles,
  createTurnEndRefreshWindow,
  markTurnEndBaseline,
  notifyWatchReparseAsync,
  type WatchFlushEntry,
} from './claude/turn-end-refresh.js';
import { generateCodexSessionTitle } from './codex/title.js';
import { scheduleCodexNamesRefresh, setCodexNamesChangeListener } from './codex/rollout/names.js';
import { watchCodexSessions } from './codex/watch.js';
import { refreshWriterLocks, writerLocksDir } from './codex/control.js';
import { consumeUnreadSuppression, suppressAutoUnread } from './claude/unread-guard.js';
import {
  activateAppStateWriter,
  applyRuntimeState,
  applySessionEffort,
  applySessionOptions,
  clearSessionOrigin,
  deactivateAppStateWriter,
  flushAppState,
  getSessionState,
  initializeAppState,
  initializeAppStateReadOnly,
  recordSessionOrigin,
  setSessionAppliedEffort,
  setSessionAppliedFastMode,
  setSessionAppliedUltracode,
  setSessionBackend,
  setSessionEffort,
  setSessionFastMode,
  setSessionUltracode,
  setUnread,
} from './state/app-state.js';
import { recordTurn as recordTelemetryTurn, reloadTelemetryForWriter } from './state/telemetry.js';
import {
  flushTurnDurations,
  loadTurnDurations,
  readTurnDurations,
  recordTurnDuration as recordStateTurnDuration,
  setTurnDurationListener,
} from './state/turn-durations.js';
import { preloadTaskInventory, setTaskInventoryChangeListener } from './state/task-inventory.js';
import {
  initUnreadTail,
  noteTailWatchersIdle,
  noteTurnEndUnread,
  reconcileUnreadOnStartup,
} from './state/unread-tail.js';
import { hasVisibleViewer } from './state/connections.js';
import {
  cleanupLegacyCostsCache,
  notifyCostsChanged,
  scheduleCostsWarmStart,
  shutdownCosts,
  warmPricing,
} from './costs/index.js';
import { invalidateExtensionCache } from './extensions/cache.js';
import {
  notifySessionsChanged as notifyReadModel,
  shutdownReadModel,
  startReadModel,
  whenReadModelInitialPassDone,
} from './read-model/index.js';
import { classifyAppendAsync } from './read-model/freshness.js';
import { getSnapshot, knownProjectPaths } from './read-model/model.js';
import { createPerfObserver } from './observability/perf.js';
import { getInteractivePool } from './transcript/interactive-pool.js';
import { closeDetailClockForWriter, initDetailClock } from './transcript/detail-clock.js';
import { initDetailVersions, resetDetailVersionsForWriter } from './transcript/detail-version.js';
import { shutdownScanPool, trimIdleScanPool } from './costs/worker-pool.js';
import { apiRouter } from './http/api.js';
import {
  attachIdentity,
  checkUpgrade,
  reloadAuthTokenForWriter,
  rotateTokenUnlessDuplicate,
  setDynamicOrigins,
  setOriginRejectedHandler,
} from './http/auth.js';
import { createApiGate } from './http/gate.js';
import { staticSourceGuard } from './http/static-guard.js';
import { requestLogMiddleware } from './http/request-log.js';
import {
  abortBoot,
  commitBoot,
  enableBootMarker,
  inspectPreviousBoot,
  logUnhandledRejection,
  markCleanExit,
  markCrashExit,
} from './logging/lifecycle.js';
import { BOOT_ID, createLogger, flushLogs } from './logging/index.js';
import {
  clearSessionOriginWithLog,
  recordSessionOriginWithLog,
  sessionOriginErrorCode,
} from './state/session-origin-log.js';
import { contentSecurityPolicy, inlineScriptHashes, securityHeaders, shellDelivery } from '@hermit/web-shell';
import { loopbackOnlyListener, refreshAllowedOrigins, refreshPublicMode, remoteStatus } from './http/remote.js';
import { list as listProcessRecords, reapAll, sweepOrphans, type ProcessRecord } from './process/registry.js';
import {
  host,
  killGroupNow,
  collectGroups,
  snapshot,
  processIdentityOf,
  type ProcessSnapshot,
} from './process/tree.js';
import { audit, flushAudit } from './state/audit.js';
import { LEGACY_DEVICE_ID, onDevicesChanged, removeDevice, resetDevicesCacheForWriter } from './state/devices.js';
import { discardLegacyWsTickets } from './state/ws-tickets.js';
import {
  assertNoLiveInstance,
  claimInstance,
  exitInstanceBusy,
  isServiceManaged,
  ownsInstanceLock,
  packageVersion,
  releaseInstance,
  releaseInstanceLock,
  type ServerRuntime,
} from './state/instance.js';
import { removeServerStopMarker, writeStopMarkerSafely, type StopMarkerReason } from './state/stop-marker.js';
import { resolveServerRuntimeIdentity } from './state/runtime-marker.js';
import { TerminalGateway } from './terminal/gateway.js';
import type { TrackedTerminal } from './terminal/manager.js';
import { Hub } from './ws/hub.js';
import { runnerStorageEnabled } from './runner/flag.js';
import { outboxAckFilePath, runnerGeneration } from './runner/paths.js';
import { RunnerDomain } from './runner/writeback.js';
import { OutboxConsumer, createCoreOutboxHandlers, type OutboxHandler } from './runner/applier.js';
import { errorReason } from './runner/outbox.js';
import { OutboxBootGate } from './runner/startup.js';
import { ExportActivity } from './runner/idle.js';
import { evaluateLegacyEntryGate, MigrationError, runStartupMigration } from './runner/migration.js';
import { getSupervisedApiBridge } from './roles/api-context.js';
import { listenWithIpcFallback } from './ipc/paths.js';
import { classifySupervisorLost } from './supervisor/api-lifecycle.js';
import {
  clearGrantAcceptance,
  getWriterLease,
  isWriterGateDraining,
  writerGateDeniedCode,
} from './supervisor/writer-gate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const supervised = getSupervisedApiBridge();
const WEB_DIST = path.resolve(__dirname, '../../web/dist');

/**
 * The shell has one inline `<script>`: the pre-paint theme bootstrap. Hashing
 * it keeps `script-src` at `'self'`, so a markdown-injected inline handler has
 * no path to execution.
 */
const SHELL_INDEX = path.join(WEB_DIST, 'index.html');
const SHELL_HASHES = existsSync(SHELL_INDEX) ? inlineScriptHashes(readFileSync(SHELL_INDEX, 'utf8')) : [];
const SHELL_CSP = contentSecurityPolicy(SHELL_HASHES);
const PLAIN_CSP = contentSecurityPolicy();

ensureStateDir();
// Legacy creates the token on first run; supervised API boots read-only until
// granted the write lease (reloadTokenForWriter persists it on activation).
if (supervised) getTokenReadOnly();
else getToken();

const runtimeIdentity = resolveServerRuntimeIdentity({
  entryPath: path.join(__dirname, 'index.ts'),
  env: process.env,
});
const runtime: ServerRuntime = {
  version: packageVersion(),
  buildId: runtimeIdentity.buildId ?? (process.env.HERMIT_BUILD_ID || ''),
  ...runtimeIdentity,
  pid: process.pid,
  pgid: process.pid,
  port: PORT,
  host: HOST,
  bootId: BOOT_ID,
  startedAt: new Date().toISOString(),
  owner:
    process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli',
  logFile: LOG_FILE,
};
const startedAtMs = Date.parse(runtime.startedAt);

// Tailscale / serve origins are added in a later stage; the hook exists now so
// the Origin allow-list has one owner. A supervised API receives its security
// state from the Supervisor instead of probing on its own.
if (!supervised) setDynamicOrigins([]);

// A tailnet that is still coming up, or a laptop that changed networks, must
// not leave the phone with a 403 it cannot clear. Refresh the allow-list on a
// light timer (the probe is cached; the HTTPS self-probe is not involved), and
// shorten the interval while Tailscale is installed but not Running — the
// usual boot race.
const REMOTE_REFRESH_ONLINE_MS = 60_000;
const REMOTE_REFRESH_OFFLINE_MS = 15_000;

let remoteRefreshTimer: NodeJS.Timeout | null = null;
let lastOnDemandRefresh = 0;

function scheduleRemoteRefresh(delayMs: number, force = false): void {
  if (remoteRefreshTimer) clearTimeout(remoteRefreshTimer);
  remoteRefreshTimer = setTimeout(() => {
    remoteRefreshTimer = null;
    void refreshRemoteOrigins(force);
  }, delayMs);
  remoteRefreshTimer.unref();
}

/**
 * `force` re-runs `tailscale status` even inside its one-minute cache. Only an
 * on-demand refresh (a rejected Origin) needs that; the periodic tick must not
 * spawn a probe every 15s on a machine where Tailscale is installed but down.
 */
async function refreshRemoteOrigins(force = false): Promise<void> {
  try {
    const status = await refreshAllowedOrigins(PORT, force);
    scheduleRemoteRefresh(status.installed && !status.online ? REMOTE_REFRESH_OFFLINE_MS : REMOTE_REFRESH_ONLINE_MS);
  } catch (error) {
    console.warn('[remote] 刷新远程入口失败', error);
    scheduleRemoteRefresh(REMOTE_REFRESH_OFFLINE_MS);
  }
}

// A rejected Origin is most often a phone holding a link whose hostname became
// valid seconds ago; re-probe now instead of waiting for the next tick. The
// 5s floor keeps a stream of bogus Origins from spawning probes.
if (!supervised) {
  setOriginRejectedHandler(() => {
    const now = Date.now();
    if (now - lastOnDemandRefresh < 5_000) return;
    lastOnDemandRefresh = now;
    scheduleRemoteRefresh(0, true);
  });
}

let hub: Hub;
let watchedConfigSignature: string | null = null;

function configStateSignature(): string {
  const state = readConfigState();
  return state.state === 'normal' ? 'normal' : `${state.state}:${state.externalHash ?? ''}`;
}

async function inspectConfigFromWatch(): Promise<void> {
  try {
    await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked(), { timeoutMs: 150, retryMs: 10 });
  } catch (error) {
    console.warn('[config] watcher 检查失败', error);
  }
  const signature = configStateSignature();
  if (signature === watchedConfigSignature) return;
  watchedConfigSignature = signature;
  try {
    hub.broadcast({ type: 'preferences_changed', preferences: getPreferences() });
  } catch (error) {
    console.warn('[config] 广播配置状态失败', error);
  }
}
// The registry resolves a session's backend from the record Hermit wrote when
// it started it, then from the indexed transcript. Both answer for sessions
// Hermit never ran (`~/.claude` and `~/.codex` are read, not owned).
setRecordedBackendSource((sessionId) => {
  const recorded = getSessionState(sessionId).backend;
  if (recorded) return recorded;
  return getSnapshot().sessions.get(sessionId)?.backend ?? null;
});
// One store for the process: the run manager, the hub (side questions), the
// fork route and the HTTP API all read and write the same bindings.
const promptStore = new PromptStore();
// A side question is a second writer for the same session. Both managers get
// the same instance so RunManager's start/dispatch guard sees it.
const sideQuestions = new SideQuestionManager();
// Exact session metadata reads go through the interactive worker metadata job
// (summary-only parse, no items); the main thread never parses a transcript.
setExactSessionMetaLoader(async (sessionId) => {
  const state = getSessionState(sessionId);
  const file = transcripts.transcriptFile?.(sessionId) ?? null;
  const backend = state.backend ?? backendOfSession(sessionId) ?? 'claude-code';
  if (!file) {
    return { listed: false, cwd: state.projectPath ?? null, modeInfo: null, goal: undefined };
  }
  try {
    const meta = await getInteractivePool().meta({ sessionId, file, backend });
    if (!meta) return null;
    const summary = meta.summary;
    return {
      listed: false,
      cwd: summary.projectPath ?? state.projectPath ?? null,
      modeInfo: {
        mode: isPermissionMode(summary.permissionMode) ? summary.permissionMode : null,
        planBaseMode: summary.planBaseMode ?? null,
        bypassAvailable: summary.bypassAvailable === true,
      },
      goal: summary.goal === undefined ? null : summary.goal,
    };
  } catch {
    return null;
  }
});
/** Turn-end settle windows: late writes after turn_end get one bounded reparse. */
const turnEndRefresh = createTurnEndRefreshWindow();
const runnerStorage = runnerStorageEnabled(createLogger({}, 'server'));
const runnerGenerationNumber = runnerGeneration();
const runnerLog = createLogger({}, 'run');
let outboxConsumer: OutboxConsumer | null = null;
let outboxDrainScheduled = false;
let outboxRetryTimer: NodeJS.Timeout | null = null;
let outboxRetryDelayMs = 1000;
const outboxBootGate = new OutboxBootGate();
/** Guards one-shot async warmups across same-process writer re-activation. */
let capabilityWarmTimer: NodeJS.Timeout | null = null;
let readModelWarmupGeneration = 0;
let readModelWarmupScheduled = false;

function scheduleOutboxRetry(): void {
  if (outboxRetryTimer) return;
  const delay = outboxRetryDelayMs;
  outboxRetryDelayMs = Math.min(outboxRetryDelayMs * 2, 30_000);
  outboxRetryTimer = setTimeout(() => {
    outboxRetryTimer = null;
    scheduleOutboxDrain();
  }, delay);
  outboxRetryTimer.unref?.();
}

function scheduleOutboxDrain(): void {
  if (!outboxConsumer || outboxDrainScheduled) return;
  outboxDrainScheduled = true;
  queueMicrotask(() => {
    outboxDrainScheduled = false;
    const consumer = outboxConsumer;
    if (!consumer) return;
    void consumer.drain().then(
      () => {
        if (outboxRetryTimer) {
          clearTimeout(outboxRetryTimer);
          outboxRetryTimer = null;
        }
        outboxRetryDelayMs = 1000;
      },
      (error: unknown) => {
        runnerLog.warn('runner_outbox_drain_failed', {
          generation: runnerGenerationNumber,
          reason: errorReason(error),
          result: 'failed',
        });
        scheduleOutboxRetry();
      },
    );
  });
}

const exportActivity = new ExportActivity();

// One server owns a STATE_DIR. The guard takes the exclusive instance lock
// before anything touches the run marker, logs, or `server.jsonl`; until it
// passes, nothing reads or writes the migration files either. A rejected
// second instance exits 75 with all files intact. A supervised API inherits
// ownership from the Supervisor (already handshaken before this module runs).
const bootIdentity = { pid: process.pid, bootId: BOOT_ID, startedAt: runtime.startedAt };
if (!supervised) {
  await assertNoLiveInstance(bootIdentity);
  if (!ownsInstanceLock(bootIdentity)) {
    if (!isServiceManaged()) releaseInstanceLock();
    exitInstanceBusy(
      'instance_lock_not_owned',
      '[hermit] 已有实例在运行（实例锁已不属于本进程）。同一个状态目录只能跑一个 server。',
    );
  }
}

// P1b: legacy entry gate (F1 off) and first-boot migration (F1 on). F2a on
// defers these to the API's write-lease grant (after grantWrite, before
// activateWriter); legacy runs them after owning instance.lock and before
// RunnerDomain/RunManager read queue/runs/spool.
async function runMigrationOrEntryGate(): Promise<void> {
  if (runnerStorage) {
    try {
      await runStartupMigration({
        stateDir: STATE_DIR,
        dataDir: DATA_DIR,
        generation: runnerGenerationNumber,
        selfPid: supervised?.supervisorPid ?? process.pid,
        log: runnerLog,
      });
    } catch (error) {
      const code = error instanceof MigrationError ? error.code : 'state_migration_failed';
      const message = error instanceof Error ? error.message : '迁移失败';
      console.error(`[hermit] ${code}: ${message}`);
      releaseInstanceLock();
      await flushLogs();
      process.exit(1);
    }
  } else {
    const gate = await evaluateLegacyEntryGate(STATE_DIR, { dataDir: DATA_DIR });
    if (!gate.allowed) {
      console.error(
        `[hermit] ${gate.code ?? 'state_migration_committed'}: ${gate.message ?? '旧布局已迁移，拒绝启动'}`,
      );
      releaseInstanceLock();
      await flushLogs();
      process.exit(1);
    }
  }
}

if (!supervised) await runMigrationOrEntryGate();

const runnerDomain = runnerStorage
  ? new RunnerDomain({
      generation: runnerGenerationNumber,
      log: runnerLog,
      onPublish: scheduleOutboxDrain,
    })
  : null;

type TurnEndInfo = { aborted: boolean; error?: string; turnId?: string; runId?: string };

async function handleTurnEnd(sessionId: string, info: TurnEndInfo): Promise<void> {
  // A Codex rollout can be written again long after this turn's
  // `task_complete`; remember the turn id so the external tracker does not
  // read that later flush as an external completion.
  externalTracker.markHandled(sessionId, info.turnId);
  // The final jsonl write of this turn can arrive after the watcher's
  // debounce. Suppress it before the aborted/viewer checks: it is Hermit's
  // own write, not an external turn.
  suppressAutoUnread(sessionId);
  // Remember the file version this turn ended at so a later watcher
  // flush can re-parse rows that the runtime wrote after turn_end.
  if (!shuttingDown) {
    markTurnEndBaseline(
      turnEndRefresh,
      sessionId,
      () => getSnapshot().sessions.get(sessionId)?.file,
      () => transcripts.transcriptFile?.(sessionId),
      Date.now(),
    );
  }
  // A turn the user stopped, or one aborted because the server is going
  // down, is not new content. `abortAllAndWait` fires this for every run.
  if (info.aborted || shuttingDown) return;
  try {
    if (hasVisibleViewer(sessionId)) return;
    const state = getSessionState(sessionId);
    if (state.unreadAt || state.archivedAt) return;
    await noteTurnEndUnread(sessionId, info.turnId ? { turnId: info.turnId } : {});
  } catch (error) {
    console.error('[unread] 标记失败', error);
  }
}

const apiCallbacks: RunManagerCallbacks = {
  broadcast: (message: ServerMsg) => hub?.broadcast(message),
  // A run wrote jsonl rows: reparse those sessions before broadcasting.
  onSessionChanged: (ids: string[]) => {
    for (const id of ids) controls.onTranscriptChanged(id);
    notifyReadModel(ids, { reparse: true });
  },
  onSessionActivity: (sessionId, activity) => hub?.notifySessionActivity(sessionId, activity),
  onSessionStateChanged: (sessionId) => hub?.notifySessionStateChanged([sessionId]),
  onTurnEnd: (sessionId, info) => {
    void handleTurnEnd(sessionId, info);
  },
  ...transcriptRunCallbacks(getInteractivePool()),
  readGoalTranscript: (sessionId) => transcripts.readGoalTranscript?.(sessionId),
  readGoalSummary: (sessionId) => {
    const session = getSnapshot().sessions.get(sessionId);
    return session ? { goal: session.summary.goal ?? null, version: session.key } : undefined;
  },
  currentGoalVersion: (sessionId) => {
    const file = transcripts.transcriptFile?.(sessionId);
    if (!file) return null;
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  },
  readSessionEffort: (sessionId: string) => {
    const state = getSessionState(sessionId);
    return state.preferredEffort !== undefined ? state.preferredEffort : state.effort;
  },
  readSessionFastMode: (sessionId: string) => {
    const state = getSessionState(sessionId);
    return state.preferredFastMode !== undefined ? state.preferredFastMode : state.fastMode;
  },
  readSessionUltracode: (sessionId: string) => {
    const state = getSessionState(sessionId);
    return state.preferredUltracode !== undefined ? state.preferredUltracode : state.ultracode;
  },
  onSessionBackend: (sessionId, backend) => {
    if (getSessionState(sessionId).backend === backend) return;
    void setSessionBackend(sessionId, backend).catch((error) => {
      console.warn('[state] 保存会话后端失败', error);
    });
  },
  // The next new draft starts from the selection this conversation was
  // created with. Writing the account memory here, once per session, keeps
  // switching model mid-conversation from rewriting it.
  onSessionCreated: (_sessionId, selection) => {
    void savePreferences({
      lastBackend: selection.backend,
      lastSelection: {
        [selection.backend]: {
          model: selection.model,
          effort: selection.effort,
          fastMode: selection.fastMode,
          ultracode: selection.ultracode,
        },
      },
    })
      .then((preferences) => hub.broadcast({ type: 'preferences_changed', preferences }))
      .catch((error) => {
        console.warn('[preferences] 保存最近选择失败', error);
      });
  },
  // Codex has no title RPC: its desktop client starts an ephemeral thread,
  // asks the model to name the first prompt, and writes the name back. Only
  // new Hermit-created sessions reach here; an existing session's native
  // name is never touched, and a failure leaves the prompt-derived title.
  onSessionFirstTurn: (info) => {
    if (info.backend !== 'codex') return;
    void generateCodexSessionTitle(info)
      .then((title) => {
        // `thread/name/set` only updates the runtime's name index; the
        // rollout bytes are unchanged, so a reparse would find nothing new
        // and never broadcast the new title.
        if (title) notifyReadModel([info.sessionId], { reparse: false });
      })
      .catch((error) => {
        console.warn('[codex] 自动标题失败', error);
      });
  },
  // A run-created session is Hermit's own record as soon as the runtime names
  // it, before the transcript has substantive rows. Broadcast after the write
  // so a client that looked while the session was still invisible gets it.
  onSessionAdopted: (sessionId, origin) => {
    void recordSessionOriginWithLog({
      log: createLogger({}, 'state'),
      sessionId,
      origin: {
        backend: origin.backend,
        projectPath: origin.cwd,
        titleSeed: origin.titleSeed,
        startedAt: origin.startedAt,
        runId: origin.runId,
        ...(origin.replaceTitle ? { replaceTitle: true } : {}),
      },
      record: recordSessionOrigin,
      onRecorded: () => {
        hub?.notifySessionsChanged([sessionId]);
      },
    });
  },
  onSessionReleased: (sessionId) => {
    void clearSessionOriginWithLog({
      log: createLogger({}, 'state'),
      sessionId,
      clear: clearSessionOrigin,
      onCleared: () => {
        hub?.notifySessionsChanged([sessionId]);
      },
    });
  },
  onEffortChanged: (sessionId, value) => {
    const current = getSessionState(sessionId);
    const preferredChanged = value.preferredEffort !== undefined && current.preferredEffort !== value.preferredEffort;
    const appliedChanged = value.effort !== undefined && current.effort !== value.effort;
    if (!preferredChanged && !appliedChanged) return;
    if (preferredChanged) {
      void setSessionEffort(sessionId, value.preferredEffort ?? null).catch((error) => {
        console.warn('[state] 保存会话推理等级失败', error);
      });
    }
    if (appliedChanged) {
      void setSessionAppliedEffort(sessionId, value.effort ?? null).catch((error) => {
        console.warn('[state] 保存实际推理等级失败', error);
      });
    }
    notifyReadModel([sessionId], { reparse: false });
  },
  onOptionsChanged: (sessionId, value) => {
    const current = getSessionState(sessionId);
    const preferredFastChanged =
      value.preferredFastMode !== undefined && current.preferredFastMode !== value.preferredFastMode;
    const appliedFastChanged = value.fastMode !== undefined && current.fastMode !== value.fastMode;
    const preferredUltraChanged =
      value.preferredUltracode !== undefined && current.preferredUltracode !== value.preferredUltracode;
    const appliedUltraChanged = value.ultracode !== undefined && current.ultracode !== value.ultracode;
    if (!preferredFastChanged && !appliedFastChanged && !preferredUltraChanged && !appliedUltraChanged) return;
    if (preferredFastChanged) {
      void setSessionFastMode(sessionId, value.preferredFastMode ?? null).catch((error) => {
        console.warn('[state] 保存会话快速模式失败', error);
      });
    }
    if (appliedFastChanged) {
      void setSessionAppliedFastMode(sessionId, value.fastMode ?? false).catch((error) => {
        console.warn('[state] 保存实际快速模式失败', error);
      });
    }
    if (preferredUltraChanged) {
      void setSessionUltracode(sessionId, value.preferredUltracode ?? null).catch((error) => {
        console.warn('[state] 保存会话 Ultracode 失败', error);
      });
    }
    if (appliedUltraChanged) {
      void setSessionAppliedUltracode(sessionId, value.ultracode ?? false).catch((error) => {
        console.warn('[state] 保存实际 Ultracode 失败', error);
      });
    }
    notifyReadModel([sessionId], { reparse: false });
  },
  isSessionBusy: (sessionId) => sideQuestions.isRunning(sessionId),
};

const outboxCallbacks: RunManagerCallbacks = runnerDomain
  ? {
      ...apiCallbacks,
      onSessionChanged: (ids) => {
        if (ids.length === 0) return;
        runnerDomain.emit({
          type: 'session.transcriptChanged',
          critical: false,
          payload: { sessionIds: ids },
        });
      },
      onSessionActivity: (sessionId, activity) => {
        runnerDomain.emit({
          type: 'session.activity',
          sessionId,
          critical: false,
          payload: { sessionId, activity },
        });
      },
      onSessionStateChanged: (sessionId) => {
        runnerDomain.emit({
          type: 'session.stateChanged',
          sessionId,
          critical: false,
          payload: { sessionId },
        });
      },
      onTurnEnd: (sessionId, info) => {
        runnerDomain.emit({
          type: 'run.turnEnd',
          sessionId,
          ...(info.runId ? { runId: info.runId } : {}),
          critical: true,
          payload: {
            sessionId,
            ...(info.runId ? { runId: info.runId } : {}),
            ...(info.turnId ? { turnId: info.turnId } : {}),
            aborted: info.aborted,
            ...(info.error ? { error: info.error } : {}),
          },
        });
      },
      onSessionBackend: (sessionId, backend) => {
        runnerDomain.emit({
          type: 'session.backend.changed',
          sessionId,
          critical: true,
          payload: { sessionId, backend },
        });
      },
      onSessionCreated: (sessionId, selection) => {
        runnerDomain.emit({
          type: 'session.created',
          sessionId,
          critical: true,
          payload: { sessionId, selection },
        });
      },
      onSessionFirstTurn: (info) => {
        runnerDomain.emit({
          type: 'session.firstTurn',
          sessionId: info.sessionId,
          critical: true,
          payload: { ...info },
        });
      },
      onSessionAdopted: (sessionId, origin) => {
        runnerDomain.emit({
          type: 'session.origin.record',
          sessionId,
          runId: origin.runId,
          critical: true,
          payload: { sessionId, origin },
        });
      },
      onSessionReleased: (sessionId) => {
        runnerDomain.emit({
          type: 'session.origin.clear',
          sessionId,
          critical: true,
          payload: { sessionId },
        });
      },
      onEffortChanged: (sessionId, value) => {
        runnerDomain.persistEffort(sessionId, value);
      },
      onOptionsChanged: (sessionId, value) => {
        runnerDomain.persistOptions(sessionId, value);
      },
    }
  : apiCallbacks;

const runManager = new RunManager(outboxCallbacks, startRunFor, promptStore, undefined, {
  writeback: runnerDomain ?? undefined,
});
hub = new Hub(runManager, transcripts, promptStore, sideQuestions, getInteractivePool());

function createRunnerOutboxConsumer(domain: RunnerDomain): OutboxConsumer {
  const coreHandlers = createCoreOutboxHandlers({
    recordTurn: (sessionId, costUsd, durationMs, eventId) => {
      recordTelemetryTurn(sessionId, costUsd, durationMs, eventId);
    },
    recordTurnDuration: async (sessionId, turnId, workedMs) => {
      recordStateTurnDuration(sessionId, turnId, workedMs);
      await flushTurnDurations();
      if (readTurnDurations(sessionId)[turnId] !== Math.round(workedMs)) {
        throw new Error('turn_duration_write_failed');
      }
    },
    applyRuntimeState: (sessionId, input) =>
      applyRuntimeState(sessionId, { ...input, context: input.context as ContextUsage | null }),
    applySessionEffort: (sessionId, input) => applySessionEffort(sessionId, input),
    applySessionOptions: (sessionId, input) => applySessionOptions(sessionId, input),
    savePromptBinding: (sessionId, binding) => {
      promptStore.saveBinding(sessionId, binding as SessionPromptBinding);
    },
  });
  const extraHandlers: Record<string, OutboxHandler> = {
    'session.created': async (event) => {
      const payload = (event.payload ?? {}) as {
        selection?: {
          backend: AgentBackend;
          model: string | null;
          effort: string | null;
          fastMode?: boolean | null;
          ultracode?: boolean | null;
        };
      };
      const selection = payload.selection;
      if (!selection) return;
      const preferences = await savePreferences({
        lastBackend: selection.backend,
        lastSelection: {
          [selection.backend]: {
            model: selection.model,
            effort: selection.effort,
            fastMode: selection.fastMode ?? null,
            ultracode: selection.ultracode ?? null,
          },
        },
      });
      hub.broadcast({ type: 'preferences_changed', preferences });
    },
    'session.backend.changed': async (event) => {
      const payload = (event.payload ?? {}) as { backend?: AgentBackend };
      if (!event.sessionId || !payload.backend) return;
      if (getSessionState(event.sessionId).backend === payload.backend) return;
      await setSessionBackend(event.sessionId, payload.backend);
    },
    'session.origin.record': async (event) => {
      const payload = (event.payload ?? {}) as {
        origin?: {
          backend: AgentBackend;
          cwd: string;
          titleSeed: string;
          startedAt: string;
          runId: string;
          replaceTitle?: boolean;
        };
      };
      const origin = payload.origin;
      if (!event.sessionId || !origin) return;
      const log = createLogger({}, 'state').child({ sessionId: event.sessionId });
      try {
        await recordSessionOrigin(event.sessionId, {
          backend: origin.backend,
          projectPath: origin.cwd,
          titleSeed: origin.titleSeed,
          startedAt: origin.startedAt,
          runId: origin.runId,
          ...(origin.replaceTitle ? { replaceTitle: true } : {}),
        });
        log.info('session_origin_recorded', { runId: origin.runId });
        hub?.notifySessionsChanged([event.sessionId]);
      } catch (error) {
        log.warn('session_origin_record_failed', {
          runId: origin.runId,
          code: sessionOriginErrorCode(error),
        });
        throw error;
      }
    },
    'session.origin.clear': async (event) => {
      if (!event.sessionId) return;
      const log = createLogger({}, 'state').child({ sessionId: event.sessionId });
      try {
        const cleared = await clearSessionOrigin(event.sessionId);
        if (!cleared) return;
        log.info('session_origin_cleared');
        hub?.notifySessionsChanged([event.sessionId]);
      } catch (error) {
        log.warn('session_origin_clear_failed', { code: sessionOriginErrorCode(error) });
        throw error;
      }
    },
    'session.firstTurn': (event) => {
      const payload = (event.payload ?? {}) as {
        sessionId?: string;
        backend?: AgentBackend;
        cwd?: string;
        text?: string;
        model?: string;
      };
      if (
        !payload.sessionId ||
        !payload.backend ||
        typeof payload.cwd !== 'string' ||
        typeof payload.text !== 'string'
      ) {
        return;
      }
      apiCallbacks.onSessionFirstTurn?.({
        sessionId: payload.sessionId,
        backend: payload.backend,
        cwd: payload.cwd,
        text: payload.text,
        ...(payload.model !== undefined ? { model: payload.model } : {}),
      });
    },
    'session.transcriptChanged': (event) => {
      const payload = (event.payload ?? {}) as { sessionIds?: string[] };
      const ids = Array.isArray(payload.sessionIds) ? payload.sessionIds : [];
      if (ids.length > 0) apiCallbacks.onSessionChanged(ids);
    },
    'session.activity': (event) => {
      const payload = (event.payload ?? {}) as { sessionId?: string; activity?: SessionActivity | null };
      const sessionId = event.sessionId ?? payload.sessionId;
      if (!sessionId) return;
      apiCallbacks.onSessionActivity?.(sessionId, payload.activity ?? null);
    },
    'session.stateChanged': (event) => {
      if (event.sessionId) apiCallbacks.onSessionStateChanged?.(event.sessionId);
    },
    'run.turnEnd': async (event) => {
      const payload = (event.payload ?? {}) as {
        sessionId?: string;
        turnId?: string;
        runId?: string;
        aborted?: boolean;
        error?: string;
      };
      const sessionId = event.sessionId ?? payload.sessionId;
      if (!sessionId) return;
      await handleTurnEnd(sessionId, {
        aborted: payload.aborted === true,
        ...(payload.error ? { error: payload.error } : {}),
        ...(payload.turnId ? { turnId: payload.turnId } : {}),
        ...(payload.runId ? { runId: payload.runId } : {}),
      });
    },
    'session.effort.changed': (event) => {
      if (event.sessionId) notifyReadModel([event.sessionId], { reparse: false });
    },
    'session.options.changed': (event) => {
      if (event.sessionId) notifyReadModel([event.sessionId], { reparse: false });
    },
    'tasks.inventory.changed': (event) => {
      if (event.sessionId) hub?.notifySessionStateChanged([event.sessionId]);
    },
  };
  return new OutboxConsumer({
    generation: runnerGenerationNumber,
    outboxFile: domain.outboxFile,
    metaFile: domain.metaFile,
    ackFile: outboxAckFilePath(),
    handlers: coreHandlers,
    extraHandlers,
    log: runnerLog,
    compact: (appliedSeq) => {
      domain.outbox.compact(appliedSeq);
    },
  });
}

setTaskInventoryChangeListener((sessionId) => {
  if (runnerDomain) {
    runnerDomain.emit({
      type: 'tasks.inventory.changed',
      sessionId,
      critical: true,
      payload: { sessionId },
    });
    return;
  }
  hub?.notifySessionStateChanged([sessionId]);
});
initUnreadTail({
  hasTailWatchers: (sessionId) => hub.tailWatcherCount(sessionId) > 0,
  hasCoveredViewer: (sessionId, targetOrder) => hub.hasCoveredViewer(sessionId, targetOrder),
  deliverExposure: (sessionId, options) => hub.deliverExposure(sessionId, options),
  notifyChanged: (sessionId) => hub.notifySessionsChanged([sessionId]),
});
hub.setTailWatcherIdleListener(noteTailWatchersIdle);
const controls = new SessionControlService({
  localHold: (sessionId) => runManager.isLocallyHeld(sessionId),
  emitChanged: (ids) => hub?.notifySessionsChanged(ids),
  onControlAppeared: (sessionId) => runManager.pauseQueueForControl(sessionId),
  backendFor: (sessionId) => {
    const state = getSessionState(sessionId);
    return state.backend ?? getSnapshot().sessions.get(sessionId)?.backend ?? backendOfSession(sessionId) ?? null;
  },
  fileFor: (sessionId) => transcripts.transcriptFile?.(sessionId) ?? null,
});
runManager.setControls(controls);
hub.setControls(controls);
const terminal = new TerminalGateway();
supervised?.bindCountsSource(() => ({
  activeRuns: runManager.openRunCount(),
  drainableRuns: runManager.drainableRunCount(),
  activeTasks: runManager.activeTaskCount(),
  activeTerminals: terminal.processes().length,
}));
const perfObserver = process.env.HERMIT_PERF_OBSERVE === '1' ? createPerfObserver({ runManager, hub, terminal }) : null;
/**
 * External turns are tracked from the transcript and the CLI registry, not
 * from Hermit's event stream. It only starts after the hub exists, because a
 * completion is broadcast like any other server message.
 */
const externalTracker = new ExternalTurnTracker({
  externalSessions,
  externalSessionsFresh: externalSessionsFreshAsync,
  isLocalRunning: (sessionId) => runManager.isRunning(sessionId),
  readPulse: readPulseForSession,
  // Whether an outside writer can exist and how an existing session is
  // continued are the runtime's declaration, not a backend-name check.
  readModelProfile: (sessionId) =>
    readModelProfileFor(
      getSessionState(sessionId).backend ??
        getSnapshot().sessions.get(sessionId)?.backend ??
        backendOfSession(sessionId),
    ),
  hasVisibleViewer,
  getSessionState,
  setUnread: (sessionId, unread, info) => (unread ? noteTurnEndUnread(sessionId, info) : setUnread(sessionId, false)),
  notifyReadModel: (ids) => notifyReadModel(ids, { reparse: true }),
  broadcast: (message) => hub.broadcast(message),
  log: (message, error) => console.warn(`[attention] ${message}`, error ?? ''),
});
// The device list is live: a socket opening or closing, a pairing, a rename or
// a revoke all reach every settings page as one event, so none of them polls.
// Coalesced: a phone reconnecting fires one per socket (and per visibility
// change), and each broadcast makes every open settings page re-read the list.
let devicesBroadcastTimer: NodeJS.Timeout | null = null;
onDevicesChanged(() => {
  if (devicesBroadcastTimer) return;
  devicesBroadcastTimer = setTimeout(() => {
    devicesBroadcastTimer = null;
    hub.broadcast({ type: 'devices_changed' });
  }, 150);
  devicesBroadcastTimer.unref();
});

/**
 * Revoke everything the **owner** key authorized. Order matters: the token is
 * already dead when the sockets close, so a client that reconnects mid-teardown
 * cannot come back with it. Runs started with it are aborted too.
 *
 * Paired devices are deliberately untouched: they have their own keys, and
 * "reset my desktop token" must not sign the phone out — that is what the
 * per-device revoke is for.
 */
async function rotateAccessToken(presented: string | null): Promise<{ token: string }> {
  // A duplicate click from another tab returns the token that is already
  // current; only a genuine rotation revokes anything.
  const { token, rotated } = rotateTokenUnlessDuplicate(presented);
  if (!rotated) return { token };
  discardLegacyWsTickets();
  const chat = hub.disconnectDevice(LEGACY_DEVICE_ID, 4001, 'token rotated');
  const term = terminal.disconnectDevice(LEGACY_DEVICE_ID, 4001, 'token rotated');
  audit('token.rotated', {
    connections: chat.closed + term.closed,
    runs: chat.runs,
    terminals: term.terminals,
  });
  return { token };
}

/**
 * Revoke one paired key. The key is removed first, so a reconnect racing this
 * call cannot slip through the disconnect and survive; then its runs stop and
 * its sockets close, then the shells it opened are killed.
 */
async function revokeDevice(id: string): Promise<{
  closed: number;
  runs: number;
  terminals: number;
} | null> {
  if (!(await removeDevice(id))) return null;
  const chat = hub.disconnectDevice(id);
  const term = terminal.disconnectDevice(id);
  return {
    closed: chat.closed + term.closed,
    runs: chat.runs,
    terminals: term.terminals,
  };
}

// Set before any route closes: during shutdown, no new run or terminal may
// start in the window where the old children are still being reaped.
let shuttingDown = false;
let exiting = false;
let listening = false;
let stopSignal = '';

/** The deadline path exits before the graceful one finishes; both go through the ownership gate. */
function logStopped(exitCode: number): void {
  const uptimeMs = Math.max(0, Date.now() - startedAtMs);
  if (exitCode === 0) markCleanExit(stopSignal || 'shutdown', uptimeMs);
  else markCrashExit(stopSignal || 'uncaught');
}

const app = express();
app.disable('x-powered-by');
// The bundle is ~1.4 MB of JavaScript; over a phone connection the transfer,
// not the parse, is what makes a cold start feel slow. API JSON already
// compresses itself in sendJson, so this only adds static assets.
app.use(compression());
app.use((_req, res, next) => {
  // HTML responses replace this with the variant that hashes the shell's
  // inline script; a non-document response ignores CSP anyway.
  for (const [name, value] of Object.entries(securityHeaders(PLAIN_CSP))) {
    res.setHeader(name, value);
  }
  next();
});

// One line per failed request with a stable code, plus every 5xx. Attached
// before the gates so a refusal still carries its request id and timing; the
// middleware leaves successful responses untouched.
app.use('/api', requestLogMiddleware);

app.use('/api', createApiGate({ isDraining: () => shuttingDown }));

// Writer gate: new mutating requests against a trial / non-holder API answer
// 503 api_not_writer; the old holder in normal draining answers api_draining.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const code = writerGateDeniedCode();
  if (!code) {
    next();
    return;
  }
  res.status(503).json({
    error: code === 'api_draining' ? 'API 正在排空' : 'API 暂无写权限',
    code,
  });
});

app.use(
  '/api',
  apiRouter({
    runManager,
    transcript: transcripts,
    prompts: promptStore,
    broadcast: (message) => hub.broadcast(message),
    notifySessionsChanged: (ids, options) => notifyReadModel(ids, options),
    sessionsRevision: () => hub.currentRevision(),
    runtime,
    rotateAccessToken,
    revokeDevice,
    refreshPublicMode: supervised ? () => supervised.refreshSecurity(true) : () => refreshPublicMode(PORT),
    ...(supervised
      ? {
          remoteStatus: (owner: string, port: number, force = false) => supervised.remoteStatus(owner, port, force),
        }
      : {}),
    controls,
    interactivePool: getInteractivePool(),
    activeTerminals: () => terminal.processes().length,
    ...(supervised ? { supervised: true } : {}),
    exportActivity,
    requestStop: (info) => {
      void shutdown(info.intent === 'switch' ? 'switch' : 'api');
    },
    ...(perfObserver ? { perfSnapshot: () => perfObserver.snapshot() } : {}),
  }),
);

app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(error);
  const type = (error as { type?: string }).type;
  const status = type === 'entity.too.large' ? 413 : 400;
  const code = type === 'entity.too.large' ? 'request_too_large' : 'request_malformed';
  res.status(status).json({
    error: type === 'entity.too.large' ? '请求体过大' : '请求格式错误',
    code,
  });
});

if (existsSync(WEB_DIST)) {
  app.use(staticSourceGuard);
  // Vite writes content-hashed files under /assets, so they can never go stale.
  // The shell itself must revalidate: a cached index.html would pin an old
  // bundle after an update.
  app.use(
    '/assets',
    express.static(path.join(WEB_DIST, 'assets'), {
      index: false,
      immutable: true,
      maxAge: '1y',
    }),
  );
  app.use(
    express.static(WEB_DIST, {
      index: false,
      maxAge: '1h',
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Content-Security-Policy', SHELL_CSP);
        }
      },
    }),
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/index.html' || path.extname(req.path)) {
      return next();
    }
    const file = path.join(WEB_DIST, 'index.html');
    // The shell is the only file whose name never changes. Without an explicit
    // revalidation header a browser may heuristically cache `/` and keep
    // pointing at an old, immutable asset hash after a rebuild — which looks
    // exactly like "the phone never picked up the new CSS".
    res.setHeader('Cache-Control', 'no-cache');
    // The dev supervisor sets HERMIT_OWNER=dev for both shells, so the dev web
    // build marks itself the same way the Vite page does. The packaged app and
    // a plain `pnpm start` keep the plain wordmark.
    if (runtime.owner !== 'dev') {
      res.setHeader('Content-Security-Policy', SHELL_CSP);
      return res.sendFile(file);
    }
    const shell = shellDelivery(readFileSync(file, 'utf8'), { dev: true });
    res.setHeader('Content-Security-Policy', shell.csp);
    res.type('html').send(shell.html);
  });
}

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' });
});

const server = createServer(app);

server.on('upgrade', (req, socket, head) => {
  if (shuttingDown) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== '/ws' && pathname !== '/ws/term') {
    socket.destroy();
    return;
  }
  const wsDenied = writerGateDeniedCode();
  if (wsDenied) {
    const body = JSON.stringify({
      error: wsDenied === 'api_draining' ? 'API 正在排空' : 'API 暂无写权限',
      code: wsDenied,
    });
    socket.write(
      `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
    return;
  }
  // The handshake can consult the device table asynchronously; own the
  // failure and fail closed, and never upgrade a socket that closed while the
  // check was in flight.
  void checkUpgrade(req).then(
    (access) => {
      if (socket.destroyed) return;
      if (!access.ok) {
        socket.write(`HTTP/1.1 ${access.status} ${access.reason ?? 'Unauthorized'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      // The connection handler reads the key this handshake was authorized with,
      // so a revocation between here and there cannot leave an anonymous socket.
      attachIdentity(req, access.identity);
      if (pathname === '/ws/term') {
        if (TERMINAL_DISABLED) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        terminal.handleUpgrade(req, socket, head);
        return;
      }
      hub.handleUpgrade(req, socket, head);
    },
    (error: unknown) => {
      console.error('[server] upgrade access check failed', error);
      if (!socket.destroyed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    },
  );
});

/* --------------------------- projects fs watcher -------------------------- */

let watcher: FSWatcher | null = null;
let watchTimer: NodeJS.Timeout | null = null;
let subagentWatchTimer: NodeJS.Timeout | null = null;
/** Latest event file path per session, used directly so a flush never scans the corpus. */
const pendingWatchFiles = createPendingWatchFiles();
const pendingSubagentIds = new Set<string>();
/** The in-flight flush, so shutdown can wait for a mark it already started. */
let flushingWatch: Promise<void> | null = null;

function flushWatch(): Promise<void> {
  // A flush awaits worker parses; a second timer must not interleave with it.
  if (flushingWatch) return flushingWatch;
  if (pendingWatchFiles.size === 0) return Promise.resolve();
  const entries = pendingWatchFiles.take();
  const run = runWatchFlush(entries);
  flushingWatch = run;
  const done = (): void => {
    if (flushingWatch === run) flushingWatch = null;
    // Writes that arrived while this flush waited for a worker.
    if (!shuttingDown && pendingWatchFiles.size > 0) scheduleWatchFlush();
  };
  run.then(done, done);
  return run;
}

async function runWatchFlush(entries: WatchFlushEntry[]): Promise<void> {
  const ids = entries.map((entry) => entry.id);
  // A rename or title row Hermit wrote itself must not be read as an external
  // turn. The suppression is one-shot and only covers the watcher's first
  // observation of that write.
  const eligible = ids.filter((id) => !consumeUnreadSuppression(id));
  // The tracker owns the transcript read: it needs the turn pulse, not just a
  // message count, and its state machine decides whether anything is news.
  if (eligible.length > 0) {
    await externalTracker.onProjectFlush(eligible, externalSessionsAsync());
  }
  runManager.refreshGoalsFromWatcher(ids);
  for (const id of ids) controls.onTranscriptChanged(id);
  // The watcher observed every write, but only a declared title line (or a
  // position the projection cannot trust) or a late write after turn_end
  // needs a reparse now. Ordinary turn content is refreshed by the run that
  // wrote it or by the external tracker once the turn ends, so a streaming
  // turn is not reparsed per write. The catch-up decision runs on every entry
  // even when the ordinary predicate already asks for a refresh, so the
  // window baseline still advances.
  await notifyWatchReparseAsync({
    entries,
    window: turnEndRefresh,
    now: Date.now(),
    isRunning: (id) => runManager.isRunning(id),
    snapshotFile: (id) => getSnapshot().sessions.get(id)?.file,
    needsRefresh: needsReadModelRefreshAsync,
    notify: notifyReadModel,
  });
}

/**
 * Whether an observed write can change something the projection reads without
 * a turn boundary: an appended title row, a position the read model does not
 * know yet, or a runtime whose turn-end signal cannot be relied on for this
 * write.
 */
async function needsReadModelRefreshAsync(id: string): Promise<boolean> {
  const session = getSnapshot().sessions.get(id);
  // An unlisted id may be a conversation the projection has never seen; its
  // first substantive rows must reach the sidebar without waiting for 60s.
  if (!session) return true;
  const profile = readModelProfileFor(session.backend);
  const hasTitle = session.summary.title.length > 0;
  if ((await classifyAppendAsync(id, session.file, profile, hasTitle)) !== 'content') return true;
  // A runtime without an outside-process registry cannot rely on the tracker
  // alone: it does read Codex's pulse, but it drops a turn end whose transcript
  // timestamp precedes the process start (copied corpora, clock skew). The
  // appended rows are then the only evidence the conversation moved, so they
  // refresh the projection directly. A run Hermit owns reports its own writes
  // through `onSessionChanged`, so it is skipped here.
  return !profile.externalSessions && !runManager.isRunning(id);
}

function scheduleWatchFlush(): void {
  if (shuttingDown) return;
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    watchTimer = null;
    // A timer callback must not surface an unhandled rejection.
    void flushWatch().catch((error) => {
      console.error('[unread] 监听刷新失败', error);
    });
  }, 800);
  watchTimer.unref?.();
}

/**
 * An external session's subagent transcript is its only live signal: this
 * instance never sees its SDK events. Coalesce the burst of writes and ask
 * clients to refetch that session's agent list. Unlike a parent transcript
 * write, nothing here needs a reparse.
 */
function scheduleSubagentNotify(): void {
  if (shuttingDown) return;
  // Throttle, not a trailing debounce: a long external agent writes for
  // minutes, and resetting the timer on every write would starve the refresh
  // until it stopped. One pending timer batches the ids seen this window.
  if (subagentWatchTimer) return;
  subagentWatchTimer = setTimeout(() => {
    subagentWatchTimer = null;
    const ids = [...pendingSubagentIds];
    pendingSubagentIds.clear();
    for (const id of ids) {
      hub.notifySubagentsChanged(id);
      // Subagent files version the parent's metadata; reparse proves whether
      // its tail projection needs a new metaVersion/contentOrder.
      notifyReadModel([id], { reparse: true });
    }
  }, 800);
  subagentWatchTimer.unref?.();
}

function sessionIdFromProjectFile(filename: string): string | null {
  const parts = filename.split(path.sep).filter(Boolean);
  if (parts.length === 2 && parts[1].endsWith('.jsonl')) {
    return parts[1].slice(0, -'.jsonl'.length);
  }
  // `<project>/<sessionId>/subagents/agent-*.jsonl` belongs to the parent
  // session; never treat the agent id as a session of its own.
  if (isSubagentProjectFile(filename)) return parts[1];
  return null;
}

function isSubagentProjectFile(filename: string): boolean {
  const parts = filename.split(path.sep).filter(Boolean);
  return parts.length >= 4 && parts[2] === 'subagents';
}

function onProjectWatchEvent(filename: string | null): void {
  if (!filename) return;
  // Costs needs the event before the session-id filter: subagent transcripts
  // are billed too, and the indexer discovers files itself.
  if (String(filename).endsWith('.jsonl')) notifyCostsChanged();
  const id = sessionIdFromProjectFile(String(filename));
  if (!id) return;
  if (!isSubagentProjectFile(String(filename))) {
    void noteSessionFileEvent('claude-code', id, path.join(CLAUDE_PROJECTS_DIR, String(filename)));
  }
  // A subagent transcript changes only its parent's agent list, and the
  // backend's provider names that parent from the file it wrote. Asking the
  // provider keeps the owner out of this watcher's file-layout knowledge.
  const owner = harnessForBackend('claude-code')?.subagents?.ownerOf?.(id, String(filename)) ?? null;
  const target = watchTarget({
    running: runManager.isRunning(id),
    subagentFile: Boolean(owner),
  });
  if (target === 'skip') return;
  if (target === 'subagent') {
    // A subagent's own files do not change the parent transcript. Broadcasting
    // `sessions_changed` would reparse it for nothing; the agent list is the
    // only reader that changed.
    pendingSubagentIds.add(owner ?? id);
    scheduleSubagentNotify();
    return;
  }
  pendingWatchFiles.recordProjectFile(id, String(filename), CLAUDE_PROJECTS_DIR);
  scheduleWatchFlush();
}

let watchRetryDelay = 1_000;
let watchRetryTimer: NodeJS.Timeout | null = null;

function scheduleWatchRetry(): void {
  if (shuttingDown || watchRetryTimer) return;
  const delay = watchRetryDelay;
  watchRetryDelay = Math.min(30_000, watchRetryDelay * 2);
  watchRetryTimer = setTimeout(() => {
    watchRetryTimer = null;
    ensureProjectWatcher();
  }, delay);
  watchRetryTimer.unref?.();
}

function dropProjectWatcher(instance: FSWatcher): void {
  if (watcher !== instance) return;
  watcher = null;
  try {
    instance.close();
  } catch {
    /* ignore */
  }
  scheduleWatchRetry();
}

function ensureProjectWatcher(): void {
  if (shuttingDown || watcher) return;
  if (!existsSync(CLAUDE_PROJECTS_DIR)) {
    scheduleWatchRetry();
    return;
  }
  try {
    const instance = watch(CLAUDE_PROJECTS_DIR, { recursive: true }, (_event, filename) => {
      onProjectWatchEvent(filename ? String(filename) : null);
    });
    watcher = instance;
    watchRetryDelay = 1_000;
    instance.on('error', () => dropProjectWatcher(instance));
    instance.on('close', () => dropProjectWatcher(instance));
  } catch {
    watcher = null;
    scheduleWatchRetry();
  }
}

/* -------------------- external terminal session registry ------------------ */

const SESSIONS_DIR = path.join(CLAUDE_CONFIG_DIR, 'sessions');
let registryWatcher: FSWatcher | null = null;
let registryRetryTimer: NodeJS.Timeout | null = null;
let registryRetryDelay = 1_000;
let registryNotifyTimer: NodeJS.Timeout | null = null;

/**
 * Reclassify SDK rows that are really CLIs in a terminal. `kind` cannot do it:
 * Hermit's own SDK children write the same value without a tty. A probe that
 * learned something can flip `heldBy` and the waiting reminder on or off, so
 * the tracker and the list are refreshed with the new snapshot.
 */
function probeInteractiveTtyAndRefresh(): void {
  void probeInteractiveTty().then((changed) => {
    if (!changed || shuttingDown) return;
    void externalTracker.onRegistryChange().catch((error) => {
      console.error('[attention] 外部状态评估失败', error);
    });
    void controls.refreshExternal();
    hub.notifySessionsChanged([]);
  });
}

function scheduleRegistryNotify(): void {
  if (registryNotifyTimer) clearTimeout(registryNotifyTimer);
  registryNotifyTimer = setTimeout(() => {
    registryNotifyTimer = null;
    // The tracker needs the status transition before the list refresh: it
    // decides completion/waiting from the same registry snapshot.
    void externalTracker.onRegistryChange().catch((error) => {
      console.error('[attention] 外部状态评估失败', error);
    });
    void controls.refreshExternal();
    // Status changes can flip `running` on any session; refresh the list.
    hub.notifySessionsChanged([]);
    probeInteractiveTtyAndRefresh();
  }, 1_200);
  registryNotifyTimer.unref?.();
}

function scheduleRegistryRetry(): void {
  if (shuttingDown || registryRetryTimer) return;
  const delay = registryRetryDelay;
  registryRetryDelay = Math.min(30_000, registryRetryDelay * 2);
  registryRetryTimer = setTimeout(() => {
    registryRetryTimer = null;
    ensureRegistryWatcher();
  }, delay);
  registryRetryTimer.unref?.();
}

function dropRegistryWatcher(instance: FSWatcher): void {
  if (registryWatcher !== instance) return;
  registryWatcher = null;
  try {
    instance.close();
  } catch {
    /* ignore */
  }
  scheduleRegistryRetry();
}

function ensureRegistryWatcher(): void {
  if (shuttingDown || registryWatcher) return;
  if (!existsSync(SESSIONS_DIR)) {
    // The directory is created lazily by Claude Code; the config-dir watcher
    // below retries quickly when it appears.
    scheduleRegistryRetry();
    return;
  }
  try {
    const instance = watch(SESSIONS_DIR, { recursive: false }, (_event, filename) => {
      if (!filename) {
        scheduleRegistryNotify();
        return;
      }
      const name = String(filename);
      if (name.endsWith('.json') || name === 'sessions') scheduleRegistryNotify();
    });
    registryWatcher = instance;
    registryRetryDelay = 1_000;
    instance.on('error', () => dropRegistryWatcher(instance));
    instance.on('close', () => dropRegistryWatcher(instance));
  } catch {
    registryWatcher = null;
    scheduleRegistryRetry();
  }
}

// Watch the config dir so a lazily-created `sessions/` directory is picked up
// without polling.
let configWatcher: FSWatcher | null = null;
let settingsNotifyTimer: NodeJS.Timeout | null = null;
const USER_SETTINGS_FILE = path.join(CLAUDE_CONFIG_DIR, 'settings.json');

/**
 * A CLI-facing editor writes the user settings without going through Hermit.
 * The model list is only read during a CLI init, so mark the cache stale and
 * let connected clients force one warm instead of waiting for the next turn.
 * The extension snapshot reads hooks, plugins and MCP servers from the same
 * file, so its cached copy has to go too.
 */
function scheduleSettingsNotify(): void {
  if (settingsNotifyTimer) clearTimeout(settingsNotifyTimer);
  settingsNotifyTimer = setTimeout(() => {
    settingsNotifyTimer = null;
    markCapabilitiesStale();
    invalidateExtensionCache('claude-code');
    hub.broadcast({
      type: 'claude_settings_changed',
      scope: 'user',
      cwd: null,
      path: USER_SETTINGS_FILE,
      version: null,
    });
  }, 250);
  settingsNotifyTimer.unref?.();
}

function ensureConfigWatcher(): void {
  if (shuttingDown || configWatcher) return;
  if (!existsSync(CLAUDE_CONFIG_DIR)) return;
  try {
    const instance = watch(CLAUDE_CONFIG_DIR, { recursive: false }, (_event, filename) => {
      if (!filename) return;
      const name = String(filename);
      if (name === 'sessions') {
        ensureRegistryWatcher();
        scheduleRegistryNotify();
      } else if (name === 'settings.json') {
        scheduleSettingsNotify();
      }
    });
    configWatcher = instance;
    instance.on('error', () => {
      if (configWatcher !== instance) return;
      configWatcher = null;
      try {
        instance.close();
      } catch {
        /* ignore */
      }
    });
  } catch {
    configWatcher = null;
  }
}

/**
 * A background job stopping (or appearing) changes only `jobs/<shortId>/state.json`,
 * which neither the transcript watcher nor the session registry sees. Poll the
 * tiny state directory so connected windows drop or get the read-only dock
 * without a reload.
 */
const BACKGROUND_OWNED_POLL_MS = 2_000;
let controlPoll: NodeJS.Timeout | null = null;
let jobsRefreshTimer: NodeJS.Timeout | null = null;
let jobsWatcher: FSWatcher | null = null;
let jobsWatchDebounce: NodeJS.Timeout | null = null;
let writerLocksWatcher: FSWatcher | null = null;
let writerLocksDebounce: NodeJS.Timeout | null = null;
let writerLocksReconcile: NodeJS.Timeout | null = null;

function codexSnapshotIds(): string[] {
  const ids: string[] = [];
  for (const [id, session] of getSnapshot().sessions) {
    const backend = getSessionState(id).backend ?? session.backend;
    if (backend === 'codex') ids.push(id);
  }
  return ids;
}

/** Control tick: reads only published memory snapshots, then polls Codex. */
function controlPollTick(): void {
  if (shuttingDown) return;
  const scan = getBackgroundJobsSnapshot();
  void controls
    .onJobsSnapshot(scan)
    .then(() => {
      if (shuttingDown) return;
      return controls.pollCodex(codexSnapshotIds());
    })
    .catch(() => undefined);
}

function refreshPublishedJobsSnapshot(source: 'watcher' | 'poll'): void {
  if (shuttingDown) return;
  void refreshBackgroundJobsAsync(backgroundJobsDir(), source)
    .then((scan) => {
      if (shuttingDown) return;
      return controls.onJobsSnapshot(scan).then(() => {
        if (shuttingDown) return;
        return controls.pollCodex(codexSnapshotIds());
      });
    })
    .catch(() => undefined);
}

function scheduleJobsWatcherRefresh(): void {
  if (jobsWatchDebounce) return;
  jobsWatchDebounce = setTimeout(() => {
    jobsWatchDebounce = null;
    refreshPublishedJobsSnapshot('watcher');
  }, 100);
  jobsWatchDebounce.unref?.();
}

function ensureJobsWatcher(): void {
  if (shuttingDown || jobsWatcher) return;
  try {
    const instance = watch(backgroundJobsDir(), { recursive: true }, () => scheduleJobsWatcherRefresh());
    jobsWatcher = instance;
    const drop = (): void => {
      if (jobsWatcher !== instance) return;
      jobsWatcher = null;
      try {
        instance.close();
      } catch {
        /* ignore */
      }
    };
    instance.on('error', drop);
    instance.on('close', drop);
  } catch {
    jobsWatcher = null;
  }
}

function pollCodexAfterLocksChanged(): void {
  if (shuttingDown) return;
  void controls.pollCodex(codexSnapshotIds()).catch(() => undefined);
}

function refreshLocksAndPoll(): void {
  if (shuttingDown) return;
  void refreshWriterLocks()
    .then(() => pollCodexAfterLocksChanged())
    .catch(() => undefined);
}

function scheduleWriterLocksRefresh(): void {
  if (writerLocksDebounce) return;
  writerLocksDebounce = setTimeout(() => {
    writerLocksDebounce = null;
    refreshLocksAndPoll();
  }, 100);
  writerLocksDebounce.unref?.();
}

function ensureWriterLocksWatcher(): void {
  if (shuttingDown || writerLocksWatcher) return;
  try {
    const instance = watch(writerLocksDir(), { recursive: false }, () => scheduleWriterLocksRefresh());
    writerLocksWatcher = instance;
    const drop = (): void => {
      if (writerLocksWatcher !== instance) return;
      writerLocksWatcher = null;
      try {
        instance.close();
      } catch {
        /* ignore */
      }
    };
    instance.on('error', drop);
    instance.on('close', drop);
  } catch {
    writerLocksWatcher = null;
  }
}

function jobsPollTick(): void {
  ensureJobsWatcher();
  ensureWriterLocksWatcher();
  refreshPublishedJobsSnapshot('poll');
}

function startControlWatcher(): void {
  if (shuttingDown || controlPoll) return;
  ensureJobsWatcher();
  ensureWriterLocksWatcher();
  refreshPublishedJobsSnapshot('poll');
  refreshLocksAndPoll();
  controlPoll = setInterval(controlPollTick, BACKGROUND_OWNED_POLL_MS);
  controlPoll.unref?.();
  jobsRefreshTimer = setInterval(jobsPollTick, BACKGROUND_OWNED_POLL_MS);
  jobsRefreshTimer.unref?.();
  writerLocksReconcile = setInterval(refreshLocksAndPoll, 60_000);
  writerLocksReconcile.unref?.();
}

function startWatching(): void {
  ensureConfigWatcher();
  ensureProjectWatcher();
  ensureRegistryWatcher();
  startControlWatcher();
  startCodexWatcher();
  // Existing registry rows are classified before the first list snapshot
  // reaches a client; later registry writes re-probe through the notify above.
  probeInteractiveTtyAndRefresh();
}

/* ---------------------------- codex fs watcher ---------------------------- */

let stopCodexWatch: (() => void) | null = null;

/**
 * A Codex transcript is outside Hermit's own writes, so its watcher feeds the
 * same flush path as a Claude transcript: the external-turn tracker decides
 * whether the write is news, and the read model reparses the file. An unlisted
 * id is queued too — a session Hermit just started has no projection row until
 * this first parse creates one.
 */
async function handleCodexWatchEvent(id: string, file: string): Promise<void> {
  // The usage ledger indexes Codex rollouts too; a transcript write must
  // reach it before the session-id filter, exactly like the Claude watcher.
  notifyCostsChanged();
  void noteSessionFileEvent('codex', id, file);
  // A subagent thread is a child rollout. Its writes change only the
  // parent's agent list: flushing the child as a session would add a
  // conversation nobody asked for. The provider owns the layout, so the
  // routing asks it instead of matching file names here.
  const provider = harnessForBackend('codex')?.subagents;
  const owner = provider?.ownerOfAsync
    ? await provider.ownerOfAsync(id, file)
    : (provider?.ownerOf?.(id, file) ?? null);
  if (owner) {
    pendingSubagentIds.add(owner);
    scheduleSubagentNotify();
    return;
  }
  const target = watchTarget({
    running: runManager.isRunning(id),
    subagentFile: false,
  });
  if (target === 'skip') return;
  pendingWatchFiles.recordFile(id, file);
  scheduleWatchFlush();
}

function startCodexWatcher(): void {
  if (stopCodexWatch || shuttingDown) return;
  stopCodexWatch = watchCodexSessions((id, file) => {
    void handleCodexWatchEvent(id, file).catch((error) => {
      console.warn('[codex] 监听刷新失败', error);
    });
  });
}

/* --------------------------------- start --------------------------------- */

let keepAwakeHandle: { stop(): void } | null = null;

/** Host-specific sleep guard (caffeinate / systemd-inhibit / Windows power request). */
function startKeepAwake(): void {
  if (!KEEP_AWAKE) return;
  keepAwakeHandle = host.keepAwake(process.pid, { onWarn: (message) => console.warn(message) });
}

function stopKeepAwake(): void {
  keepAwakeHandle?.stop();
  keepAwakeHandle = null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/** Let queued log/audit lines land before an explicit process exit. */
async function flushDiagnostics(): Promise<void> {
  await Promise.allSettled([
    withTimeout(flushLogs(), 500),
    // The supervised API waits for the Supervisor's audit ack before closing
    // IPC, so give the forward queue more than the local file flush budget.
    withTimeout(flushAudit(), 2_000),
    withTimeout(flushTurnDurations(), 500),
  ]);
}

/**
 * Final deadline path. Too late for graceful waits, but not for the one
 * guarantee that matters: do not exit while our own groups are still alive.
 * The shutdown-start snapshot supplies groups the recorded pgids cannot reach
 * (a terminal's foreground job runs in its own group), and the fresh table
 * rejects a recycled pgid before anything is signalled.
 */
async function hardExit(
  exitCode: number,
  records: ProcessRecord[],
  terminals: TrackedTerminal[],
  earlyTree: Promise<ProcessSnapshot | null>,
): Promise<void> {
  if (exiting) return;
  exiting = true;
  try {
    const recorded = [
      ...records.map((record) => ({
        pid: record.pid,
        pgid: record.pgid,
        startedAt: Date.parse(record.startedAt),
      })),
      ...terminals.map((entry) => ({
        pid: entry.pid,
        pgid: entry.pgid,
        startedAt: entry.startedAt,
      })),
    ];
    const groups = new Map<number, number>();
    for (const target of recorded) groups.set(target.pgid, target.startedAt);
    const early = await earlyTree;
    if (early) {
      for (const target of collectGroups(early, recorded)) {
        if (!groups.has(target.pgid)) groups.set(target.pgid, target.startedAt);
      }
    }
    const table = await withTimeout(snapshot(), 600);
    if (!table) {
      console.warn('[process] 关机时读不到进程表，跳过兜底 SIGKILL');
    } else if (host.platform === 'win32') {
      // Windows has no groups/signals: each recorded tree is reaped with a
      // fresh identity check before TerminateProcess. Keep the deadline bound.
      const trees = recorded.map((target) =>
        host.reapProcess(target.pid, target.pgid, {
          graceMs: 0,
          startedAt: target.startedAt,
          table,
        }),
      );
      await withTimeout(Promise.allSettled(trees), 1_000);
    } else {
      for (const [pgid, startedAt] of groups) killGroupNow(pgid, startedAt, table);
    }
  } catch {
    /* exit anyway */
  }
  logStopped(exitCode);
  if (!supervised) {
    try {
      releaseInstance();
      releaseInstanceLock();
    } catch {
      /* ignore */
    }
  }
  // Flush (and await the Supervisor's audit ack) before closing IPC.
  await flushDiagnostics();
  supervised?.close();
  process.exit(exitCode);
}

const serverLog = createLogger();

/**
 * Current in-memory counts at stop time. `activeTerminals` includes terminals
 * whose window is inside its reconnect grace window: the shell's stop
 * confirmation and the busy 409 read the same numbers.
 */
function stopCounts(): { activeRuns: number; activeTasks: number; activeTerminals: number } {
  return {
    activeRuns: runManager.openRunCount(),
    activeTasks: runManager.activeTaskCount(),
    activeTerminals: terminal.processes().length,
  };
}

function writeStopMarker(reason: StopMarkerReason): void {
  const processStart = processIdentityOf(process.pid)?.startToken;
  writeStopMarkerSafely(
    STOP_MARKER_FILE,
    {
      version: 1,
      pid: process.pid,
      bootId: BOOT_ID,
      ...(processStart ? { processStart } : {}),
      startedAt: runtime.startedAt,
      requestedAt: new Date().toISOString(),
      reason,
    },
    serverLog,
  );
}

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopSignal = signal;
  console.log(`\n[${signal}] 正在关闭…`);
  // Explicit stops (API, SIGTERM, SIGINT) leave an intent marker for sibling
  // shells; crashes, stdio EOF and uncaught errors never write one. A supervised
  // API leaves the marker and lifecycle ownership to the Supervisor.
  if (!supervised && (signal === 'api' || signal === 'switch' || signal === 'SIGTERM' || signal === 'SIGINT')) {
    if (signal !== 'api' && signal !== 'switch') {
      serverLog.logAlways('info', 'server_stop_requested', { reason: signal, ...stopCounts() });
    }
    writeStopMarker(signal);
  }

  // In-memory copies for the deadline path: the registry may be cleared while
  // the graceful waits are still running.
  const records = listProcessRecords();
  const terminals = terminal.processes();
  // Taken now, while every shell is still alive: a terminal's foreground job
  // leaves the ancestry once its shell dies. The deadline path uses it only to
  // find groups; each one is still verified against a fresh table.
  const earlyTree = withTimeout(snapshot(), 600);

  // Hard cap below the desktop shell's 8s stop budget (plus this path's own
  // 600ms verification), so our audited SIGKILL wins the race. Unlike the old
  // unref()ed timer this one stays referenced, so it still fires after
  // server.close() removed the last handle.
  setTimeout(() => {
    void hardExit(exitCode, records, terminals, earlyTree);
  }, 6500);

  if (watchTimer) clearTimeout(watchTimer);
  if (subagentWatchTimer) clearTimeout(subagentWatchTimer);
  if (watchRetryTimer) clearTimeout(watchRetryTimer);
  if (registryRetryTimer) clearTimeout(registryRetryTimer);
  if (registryNotifyTimer) clearTimeout(registryNotifyTimer);
  if (controlPoll) clearInterval(controlPoll);
  controlPoll = null;
  if (jobsRefreshTimer) clearInterval(jobsRefreshTimer);
  jobsRefreshTimer = null;
  if (writerLocksReconcile) clearInterval(writerLocksReconcile);
  writerLocksReconcile = null;
  if (jobsWatchDebounce) clearTimeout(jobsWatchDebounce);
  jobsWatchDebounce = null;
  if (writerLocksDebounce) clearTimeout(writerLocksDebounce);
  writerLocksDebounce = null;
  for (const watcher of [jobsWatcher, writerLocksWatcher]) {
    if (!watcher) continue;
    try {
      watcher.close();
    } catch {
      /* ignore */
    }
  }
  jobsWatcher = null;
  writerLocksWatcher = null;
  controls.shutdown();
  if (settingsNotifyTimer) clearTimeout(settingsNotifyTimer);
  externalTracker.shutdown();
  // A flush already reading counts may be about to mark a session; let it
  // finish before the process exits. The parses are worker jobs, so this is
  // bounded — and capped here in case a worker hangs.
  if (flushingWatch) await withTimeout(flushingWatch, 1500);
  for (const instance of [watcher, registryWatcher, configWatcher]) {
    try {
      instance?.close();
    } catch {
      /* ignore */
    }
  }
  try {
    stopCodexWatch?.();
  } catch {
    /* ignore */
  }
  stopCodexWatch = null;
  stopKeepAwake();

  // Stop taking new terminal/WS work immediately. Terminal reaping starts now
  // and runs parallel to the SDK's graceful window; the SDK gets its 5s, then
  // whatever it left gets a short group grace.
  const terminalClose = terminal.close();
  const abort = runManager.abortAllAndWait(5000);
  setTaskInventoryChangeListener(null);
  const readModelClose = shutdownReadModel();
  const costsClose = shutdownCosts();
  try {
    hub.close();
  } catch {
    /* ignore */
  }

  await Promise.allSettled([abort, terminalClose, readModelClose, costsClose]);
  try {
    runManager.shutdown();
  } catch {
    /* ignore */
  }
  try {
    if (outboxRetryTimer) {
      clearTimeout(outboxRetryTimer);
      outboxRetryTimer = null;
    }
    runnerDomain?.flush();
    if (outboxConsumer) await outboxConsumer.drain();
  } catch {
    /* shutdown still proceeds; unacked events replay on the next boot */
  }
  // Every run has settled (aborted) by now; close the resident Codex
  // connections before the process sweep, so a crash-looking exit is not
  // mistaken for an unexpected one.
  await closeCodexConnections('shutdown').catch(() => {});
  // Workers are only terminated after the projection stopped queueing jobs.
  await shutdownScanPool();

  try {
    await reapAll({ graceMs: 500 });
  } catch {
    /* the deadline path still runs */
  }

  logStopped(exitCode);
  if (!supervised) {
    releaseInstance();
    releaseInstanceLock();
  }
  // Exit through the same audited path: a bare process.exit() here could win
  // the race against a hardExit that is still verifying identities.
  server.close(() => {
    void hardExit(exitCode, records, terminals, earlyTree);
  });
  // If a client keeps the HTTP server open, the same deadline path runs
  // instead of exiting with children still alive.
  setTimeout(() => {
    void hardExit(exitCode, records, terminals, earlyTree);
  }, 2000);
}

// Handlers are registered only after the instance guard and boot commit
// succeed: a rejected second instance or a process killed before commit must
// not write `server_stopped` or touch the previous instance's marker.
function registerProcessHandlers(): void {
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // The supervising wrapper is gone when its end of the console pipe closes.
  // Shut down instead of letting EPIPE turn into the uncaughtException loop.
  guardStdio([process.stdout, process.stderr], () => void shutdown('stdio'));
  process.on('uncaughtException', (error) => {
    try {
      console.error('[uncaught]', error);
    } catch {
      /* the console may already be gone; shutdown still has to run */
    }
    // Leaving a zombie listener behind is worse than restarting: the dev
    // supervisor and the desktop shell both treat exit as "start again".
    void shutdown('uncaught', 1);
  });
  // Deliberately does not exit: this runtime treats an unhandled rejection as
  // a logged defect, not a reason to stop serving.
  process.on('unhandledRejection', (error) => {
    console.error('[unhandled]', error);
    logUnhandledRejection(error);
  });
}

if (!supervised) {
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`[hermit] 端口 ${PORT} 已被占用（EADDRINUSE），换一个 PORT 或停止占用它的进程。`);
    } else if (error.code === 'EACCES') {
      console.error(`[hermit] 没有权限监听 ${HOST}:${PORT}（EACCES）。`);
    } else {
      console.error('[hermit] server 启动失败', error);
    }
    if (!listening) {
      // Never became the instance: drop this boot's marker (ownership-gated)
      // instead of leaving a false unclean record, and release the directory.
      abortBoot();
      releaseInstanceLock();
    }
    void flushDiagnostics().then(() => process.exit(1));
  });
} else {
  server.on('error', (error: NodeJS.ErrnoException) => {
    // EINVAL/ENAMETOOLONG while binding the internal socket are handled by the
    // fallback listener; only terminal failures reach the exit path here.
    if (!listening && (error.code === 'EINVAL' || error.code === 'ENAMETOOLONG')) return;
    console.error('[hermit] API 内部监听失败', error);
    if (!listening) abortBoot();
    void flushDiagnostics().then(() => process.exit(1));
  });
}

// The instance guard already ran and took the exclusive lock above (before the
// migration/gate). The orphan sweep must happen before listen: sweeping a live
// instance's children would kill its runs. A supervised API defers sweep,
// marker commit, SQLite handles and writers until it holds the write lease.
if (!supervised) {
  await sweepOrphans();
  // Read the previous run's marker and last log line before this boot writes
  // anything new, then commit: boot_unclean -> log_config_invalid -> new marker
  // -> bootCommitted -> server_started. Only after commit may exit handlers run.
  const previousBoot = inspectPreviousBoot();
  commitBoot(previousBoot);
  removeServerStopMarker(STOP_MARKER_FILE);
}
registerProcessHandlers();
try {
  if (supervised) {
    // Read-only trial / pre-grant load: validate and populate in-memory views
    // without touching config recovery, SQLite handles, watchers or markers.
    await loadTurnDurations();
    initializeAppStateReadOnly();
    readConfigState();
    await preloadTaskInventory();
    watchedConfigSignature = configStateSignature();
  } else {
    initDetailClock();
    initDetailVersions();
    await loadTurnDurations();
    await initializeConfigRecovery();
    await preloadTaskInventory();
    initializeAppState();
    watchedConfigSignature = configStateSignature();

    // Seed the Host/Origin allow-list before the first request can arrive: a phone
    // holding the MagicDNS URL reconnects immediately after a restart, and a
    // missing origin turns a still-valid pairing code into a 403. Bounded, though:
    // a wedged `tailscale` CLI must not hold the port shut — the probe keeps
    // running in the background and the periodic refresh picks its answer up.
    // In supervised mode the Supervisor owns that probe and pushes the snapshot.
    await Promise.race([
      refreshAllowedOrigins(PORT).catch((error: unknown) => {
        console.warn('[remote] 启动时探测远程入口失败', error);
      }),
      new Promise((resolve) => setTimeout(resolve, 750)),
    ]);
  }
} catch (error) {
  console.error('[hermit] server 启动失败', error);
  abortBoot();
  releaseInstanceLock();
  await flushDiagnostics();
  process.exit(1);
}
// Guard and state initialization are complete (including
// `initializeAppState`/`ensureWatcher`); the outbox consumer may start now.
if (!supervised) outboxBootGate.markReady();

function startRuntimeWorkers(): void {
  // Writer startup/activation is the only point allowed to remove legacy
  // cost-cache files from the state directory.
  cleanupLegacyCostsCache();
  // Fetching and indexing the remote price snapshot is a one-time cost that
  // would otherwise land on the first cost page, competing with its scan.
  warmPricing();

  // Build the read model in the background. The first list/search can answer
  // from the persisted projection while the passes catch up.
  setCodexNamesChangeListener((ids) => notifyReadModel(ids, { reparse: false }));
  startReadModel({
    notifySessionsChanged: (ids) => hub.notifySessionsChanged(ids),
    onConfigExternalChange: () => {
      void inspectConfigFromWatch();
    },
  });
  scheduleCodexNamesRefresh();
  setTurnDurationListener((id) => {
    notifyReadModel([id], { reparse: true });
    hub?.notifySessionStateChanged([id]);
  });

  // The outbox consumer writes state.json/config.json/ack and replays the
  // previous boot's events; start it only after the instance guard, state
  // initialization and the read model are in place.
  outboxConsumer = null;
  outboxBootGate.start(() => {
    if (!runnerDomain || outboxConsumer) return;
    outboxConsumer = createRunnerOutboxConsumer(runnerDomain);
    scheduleOutboxDrain();
  });

  // Keep one interactive worker warm so the first session detail read does not
  // pay the isolate startup (transpile + parser module graph) on the UI path.
  getInteractivePool().prewarm(1);

  // The ledger catches up in the background too, but only after the read
  // model's first pass and its parked workers are gone: both indexers running
  // at once doubles the parse workers and the process's peak memory. A
  // same-process re-activation restarts the read model; a stale hook from the
  // previous activation must not run after it was replaced.
  if (!readModelWarmupScheduled) {
    readModelWarmupScheduled = true;
    const generation = readModelWarmupGeneration;
    void whenReadModelInitialPassDone()
      .then(async () => {
        if (generation !== readModelWarmupGeneration) return;
        await trimIdleScanPool();
        if (generation !== readModelWarmupGeneration) return;
        scheduleCostsWarmStart(0);
        await reconcileUnreadOnStartup().catch((error: unknown) => {
          console.warn('[unread] 启动对账失败', error);
        });
      })
      .catch(() => undefined);
  }

  // Watchers rebuild themselves with backoff if the directory is missing or
  // the underlying handle is lost.
  startWatching();

  // Warm every registered runtime's model/command list for configured
  // projects, one at a time, so the new-conversation picker is ready before
  // the first run. The loop lives in the capability store and goes through the
  // harness registry: a third backend needs no change here. At most one timer
  // is pending per activation window.
  if (!capabilityWarmTimer) {
    capabilityWarmTimer = setTimeout(() => {
      capabilityWarmTimer = null;
      void warmAllCapabilities(loadConfig().projects.map((project) => project.path)).catch(() => {
        // Startup warm-up is best effort; the picker retries on its own request.
      });
      // The skill/command projections are read by both the extension page and
      // the composer; warming them here means a page visit paints the last list
      // instead of spawning a runtime. It scans the same project set the
      // extension page asks for, so the warm snapshot is not for another scope.
      void warmInventories([...knownProjectPaths()]).catch(() => {
        // A warm-up failure leaves the previous projection; the first read retries.
      });
    }, 600);
    capabilityWarmTimer.unref?.();
  }
}

function onListening(options: { startWorkers?: boolean } = {}): void {
  listening = true;
  if (!supervised) claimInstance(runtime);
  startKeepAwake();

  // Non-blocking: probe the tailnet so its origins are allow-listed (and the
  // HTTPS self-probe can pass) before the first settings request arrives. The
  // timer keeps them current afterwards. The Supervisor owns this in
  // supervised mode.
  if (!supervised) {
    void remoteStatus(runtime.owner, PORT)
      .then((status) => {
        scheduleRemoteRefresh(
          status.tailscale.installed && !status.tailscale.online ? REMOTE_REFRESH_OFFLINE_MS : REMOTE_REFRESH_ONLINE_MS,
        );
      })
      .catch((error: unknown) => {
        console.warn('[remote] 远程入口探测失败', error);
        scheduleRemoteRefresh(REMOTE_REFRESH_OFFLINE_MS);
      });
  }

  const loopbackOnly = loopbackOnlyListener();
  const urls: string[] = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
  if (!loopbackOnly) {
    for (const list of Object.values(networkInterfaces())) {
      for (const net of list ?? []) {
        if (net.internal) continue;
        const address = net.family === 'IPv6' ? `[${net.address}]` : net.address;
        urls.push(`http://${address}:${PORT}`);
      }
    }
  }
  console.log(`\nHermit server ${runtime.version}${runtime.buildId ? ` (${runtime.buildId})` : ''}`);
  console.log(`  pid=${process.pid} port=${PORT} host=${HOST} owner=${runtime.owner}`);
  console.log(
    `  state=${STATE_DIR}${DATA_DIR !== STATE_DIR ? ` data=${DATA_DIR}` : ''}${runtime.logFile ? ` log=${runtime.logFile}` : ''}`,
  );
  for (const url of urls) console.log(`  ${url}`);
  if (loopbackOnly) {
    console.log(
      '\n仅本机可访问。需要远程访问时用 HERMIT_REMOTE=1 启动：仍要令牌，且只接受本机与 Tailscale 网段的连接。',
    );
  } else {
    console.log(
      '\n远程访问：其他设备在左侧主菜单的“远程连接”页点“配对设备”，用配对码接入。本机令牌只在本机有效，不要发到其他设备。',
    );
    console.log(
      '来源限制：默认只接受本机与 Tailscale 网段。局域网设备需要 HERMIT_ALLOWED_SOURCES=192.168.1.0/24 这类白名单。',
    );
  }
  if (!TERMINAL_DISABLED) {
    console.log('终端：开启（服务器端 shell，仅限受信设备使用。可用 HERMIT_TERMINAL_DISABLED=1 关闭）');
  } else {
    console.log('终端：已按要求关闭');
  }

  if (options.startWorkers !== false) startRuntimeWorkers();
}

/**
 * Stop write workers and close writable SQLite handles before releasing or
 * reloading the lease. Reads already in memory stay available while the old
 * API drains; HTTP writes are refused by the writer gate.
 */
async function deactivateSupervisedWriters(): Promise<void> {
  if (capabilityWarmTimer) {
    clearTimeout(capabilityWarmTimer);
    capabilityWarmTimer = null;
  }
  readModelWarmupGeneration += 1;
  readModelWarmupScheduled = false;
  try {
    await flushAppState();
  } catch {
    /* best effort during drain */
  }
  try {
    await flushTurnDurations();
  } catch {
    /* best effort during drain */
  }
  deactivateAppStateWriter();
  if (outboxRetryTimer) {
    clearTimeout(outboxRetryTimer);
    outboxRetryTimer = null;
  }
  outboxConsumer = null;
  await Promise.allSettled([shutdownReadModel(), shutdownCosts()]);
  closeDetailClockForWriter();
  resetDetailVersionsForWriter();
}

/**
 * grantWrite reload + activation: close read-only/old handles, run the F1
 * migration/entry gate, reload every API-domain persisted state, then start
 * write workers/config watcher/outbox/marker writer. The Supervisor commits
 * held only after the API replies activateWriter(epoch).
 */
async function activateSupervisedWriters(): Promise<void> {
  await deactivateSupervisedWriters();
  await runMigrationOrEntryGate();

  reloadTokenForWriter();
  reloadAuthTokenForWriter();
  readConfigState();
  await initializeConfigRecovery();
  watchedConfigSignature = configStateSignature();
  await loadTurnDurations();
  reloadTelemetryForWriter();
  resetDevicesCacheForWriter();
  promptStore.reloadBindingsForWriterActivation();
  await preloadTaskInventory();
  runManager.reloadQueuesForWriterActivation();
  activateAppStateWriter();

  await sweepOrphans();
  enableBootMarker();
  const previousBoot = inspectPreviousBoot();
  commitBoot(previousBoot);

  outboxBootGate.markReady();
  startRuntimeWorkers();
}

async function drainSupervisedWriters(): Promise<void> {
  await deactivateSupervisedWriters();
}

async function handleSupervisorLost(): Promise<void> {
  if (shuttingDown) return;
  const retryMs = Math.max(10, Number(process.env.HERMIT_SE_RETRY_MS ?? 200) || 200);
  const retryAttempts = Math.max(1, Number(process.env.HERMIT_SE_RETRY_ATTEMPTS ?? 3) || 3);
  const waitMs = Math.max(10, Number(process.env.HERMIT_SE_WAIT_MS ?? 60_000) || 60_000);
  const lease = getWriterLease();
  const action = classifySupervisorLost({
    lease,
    apiBootId: supervised?.apiBootId ?? '',
    role: supervised?.isTrial() ? 'trial' : 'active',
    draining: isWriterGateDraining(),
  });
  if (action === 'retry_exit') {
    // Trial / draining non-holder: finite retries then exit. A new Supervisor
    // never recovers these roles, so exiting frees the slot for a fresh API.
    setTimeout(() => {
      if (!shuttingDown) void shutdown('ipc_disconnect', 1);
    }, retryMs * retryAttempts);
    return;
  }
  if (lease?.state === 'granted') {
    // S-e: stay waiting for activation; never self-activate while detached.
    clearGrantAcceptance();
  }
  // Active holder / free API: wait bounded for the same Supervisor to be
  // replaced, reconnecting in place with the same apiBootId/pid/role. The new
  // Supervisor validates us against its recovery table and replays the lease
  // and grant/drain action; nothing is written until that replay arrives.
  const deadlineMs = Date.now() + waitMs;
  void (async () => {
    let reconnected = false;
    try {
      reconnected = (await supervised?.reconnectUntil?.(deadlineMs, () => shuttingDown)) ?? false;
    } catch {
      reconnected = false;
    }
    if (reconnected || shuttingDown) return;
    const latestState = getWriterLease()?.state ?? null;
    if (latestState === 'releasing' || latestState === 'held') await drainSupervisedWriters();
    if (!shuttingDown) await shutdown('ipc_disconnect', 1);
  })();
}

if (supervised) {
  supervised.setShutdownHandler((reason) => {
    if (reason === 'switch') void shutdown('switch');
    else if (reason === 'SIGTERM' || reason === 'SIGINT') void shutdown(reason);
    else void shutdown('api');
  });
  supervised.setSupervisorLostHandler(() => {
    void handleSupervisorLost();
  });
  try {
    const bound = await listenWithIpcFallback(server, { kind: 'api', apiBootId: BOOT_ID }, { stateDir: STATE_DIR });
    onListening({ startWorkers: false });
    supervised.reportEndpoint(bound.recorded);
    if (supervised.isTrial()) {
      supervised.markTrialReady();
    } else {
      let lastLease: { holderBootId: string | null; state: string } | null = null;
      supervised.setWriteLeaseHandler((lease) => {
        const me = lease.holder?.apiBootId === supervised.apiBootId;
        const wasMe = lastLease?.holderBootId === supervised.apiBootId;
        lastLease = { holderBootId: lease.holder?.apiBootId ?? null, state: lease.state };
        if (wasMe && !(me && (lease.state === 'held' || lease.state === 'releasing' || lease.state === 'granted'))) {
          void deactivateSupervisedWriters();
        }
      });
      supervised.setWriteGrantHandler(async () => {
        await activateSupervisedWriters();
      });
      supervised.setWriteDrainHandler(async () => {
        await drainSupervisedWriters();
      });
      supervised.setWriteHeldHandler(() => {
        supervised.markReady();
      });
    }
  } catch (error) {
    console.error('[hermit] API 内部 socket 监听失败', error);
    if (!listening) abortBoot();
    await flushDiagnostics();
    process.exit(1);
  }
} else {
  server.listen(PORT, HOST, () => {
    onListening();
  });
}
