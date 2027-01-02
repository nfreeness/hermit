/**
 * Shared API<->Runner RPC contract types (P2c B1 skeleton).
 *
 * Pure types/constants: B2 implements the Runner RPC server and the API
 * client, B3 adds terminal relay frames on the same connection.
 */
import type { ActiveExportsReceipt, RunnerOutboxDrained, SupervisorRunnerState } from '../supervisor/schema.js';
import { RUNNER_RPC_METHOD, type RunnerRpcMethod } from './methods.js';

export const RUNNER_RPC_ERROR_CODES = [
  'run_not_found',
  'run_ended',
  'session_busy',
  'terminal_not_owned',
  'session_owned_elsewhere',
  'write_lease_stale',
  'runner_unavailable',
  'runner_timeout',
  'rpc_capability_unsupported',
  'rpc_version_unsupported',
  'runner_start_failed',
  'runner_not_running',
  'terminal_unavailable',
] as const;

export type RunnerRpcErrorCode = (typeof RUNNER_RPC_ERROR_CODES)[number];

export interface RunnerRpcError {
  code: RunnerRpcErrorCode;
  message?: string;
  /** Stable sub-reason (e.g. `write_lease_stale.reason`, `runner_start_failed.reason`). */
  reason?: string;
}

export type RunnerStartFailureReason =
  | 'runner_role_missing'
  | 'runner_not_running'
  | 'target_not_supported'
  | 'runner_socket_failed'
  | 'runner_handshake_failed';

export const RUNNER_RPC_LEASE_STATES = ['free', 'granted', 'held', 'releasing'] as const;
export type RunnerRpcLeaseState = (typeof RUNNER_RPC_LEASE_STATES)[number];

/** Structural subset of `supervisor.json.writeLease` cached by the API/Runner. */
export interface RunnerRpcLease {
  epoch: number;
  state: RunnerRpcLeaseState;
  holder: { apiBootId: string } | null;
}

export type RunnerRpcDirection = 'request' | 'reverse';
export type RunnerRpcFenceReason = 'stale_epoch' | 'not_holder' | 'not_activated';

export interface FenceRunnerRequestInput {
  cachedLease: RunnerRpcLease;
  writeEpoch: number;
  apiBootId: string;
  direction: RunnerRpcDirection;
}

export type FenceRunnerRequestResult =
  | { ok: true }
  | { ok: false; errorCode: 'write_lease_stale'; reason: RunnerRpcFenceReason };

export interface RunnerLeasePush {
  type: 'api.writeLease';
  epoch: number;
  holder: { apiBootId: string; pid: number; buildKey: string } | null;
  state: RunnerRpcLeaseState;
}

/** Supervisor heartbeat/control acknowledgement with the persisted export set. */
export type RunnerHeartbeatReceipt = ActiveExportsReceipt;

export interface RunnerStatsPayload {
  generation: number;
  activeRuns: number;
  drainableRuns: number;
  activeTasks: number;
  activeTerminals: number;
  statsSeq: number;
  lastEventSeq: number;
}

export interface InterruptedEvent {
  eventId: string;
  runId: string;
  sessionId: string;
  generation: number;
  reason: 'runner_dead';
  detectedAt: string;
  terminalSeq: number | null;
  ackedAt?: string;
  ackedBy?: string;
}

export interface OutboxEventEnvelope {
  v: 1;
  eventId: string;
  generation: number;
  seq: number;
  type: string;
  runId?: string;
  sessionId?: string;
  critical: boolean;
  payload: unknown;
  createdAt: string;
}

export interface RunSubscribeCursor {
  generation: number;
  seq: number;
}

/* ---------- Per-method params / results ---------- */

export interface RunnerHelloParams {
  generation: number;
  buildKey: string;
  pid: number;
  processStart?: string;
  socketPath: string;
  protocolEpoch: number;
  capabilities: string[];
  lastEventSeq?: number;
}

export interface RunnerHelloResult {
  generation: number;
  runnerState: SupervisorRunnerState;
  writeLease: RunnerLeasePush;
  outboxPendingReplay: number[];
}

export type RunnerPingParams = Record<string, never>;

export interface RunnerPingResult {
  supervisorBootId: string;
  writeLease: RunnerLeasePush;
  activeExports: (string | number)[];
  activeExportsVersion: number;
  persisted: true;
}

export type RunnerStatsParams = Omit<RunnerStatsPayload, 'generation'>;

export interface RunnerStatsResult {
  writeLease: RunnerLeasePush;
  outboxPendingReplay: number[];
  activeExportsReceipt: RunnerHeartbeatReceipt;
}

export interface RunSubscribeParams {
  runId: string;
  cursor?: RunSubscribeCursor;
  /** Client-side subscription id correlation. */
  subscriptionId?: string;
}

export interface RunSubscribeResult {
  subscriptionId: string;
  cursor?: RunSubscribeCursor;
}

export interface RunStartParams {
  sessionId: string;
  runId?: string;
  prompt?: string;
  idempotencyKey?: string;
}

export interface RunStartResult {
  runId: string;
  generation: number;
}

export interface RunStatusParams {
  runId: string;
}

export interface RunStatusResult {
  runId: string;
  status: 'queued' | 'running' | 'ended' | 'unknown';
  generation?: number;
  terminalSeq?: number;
}

export interface RunCommandParams {
  runId: string;
  command?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface RunCommandResult {
  runId: string;
  accepted: boolean;
}

export interface RunResyncParams {
  runId: string;
  cursor?: RunSubscribeCursor;
  terminalSeq?: number;
}

export interface RunResyncResult {
  runId: string;
  status: 'queued' | 'running' | 'ended' | 'unknown';
  terminalSeq?: number;
  events: unknown[];
}

export interface RunnerOverviewParams {
  sessionId?: string;
}

export interface RunnerOverviewResult {
  generation: number;
  stats: RunnerStatsPayload;
  sessions: unknown[];
}

export interface RunnerSessionQueryParams {
  sessionId: string;
}

export interface RunnerSessionQueryResult {
  session: unknown | null;
}

export interface RunnerDiagnosticsParams {
  generation?: number;
}

export interface RunnerDiagnosticsResult {
  generation: number;
  stats: RunnerStatsPayload;
  outbox: { lastSeq: number; pendingCritical?: number };
}

export interface SessionWaitIdleParams {
  sessionId: string;
  timeoutMs?: number;
}

export interface SessionWaitIdleResult {
  sessionId: string;
  idle: boolean;
}

export interface SessionReleaseLiveRunParams {
  sessionId: string;
  runId?: string;
  idempotencyKey?: string;
}

export interface SessionReleaseLiveRunResult {
  sessionId: string;
  released: boolean;
}

export interface ExportLiveGapParams {
  generation: number;
  sessionId?: string;
}

export interface ExportLiveGapResult {
  gaps: unknown[];
}

export interface ExportMarkFlushedParams {
  generation: number;
  sessionId?: string;
  throughSeq?: number;
  idempotencyKey?: string;
}

export interface ExportMarkFlushedResult {
  marked: number;
}

export interface SessionSetRuntimeStateParams {
  sessionId: string;
  generation: number;
  version: number;
  mode: unknown;
  context: unknown;
  appliedEffort: string | null;
  appliedFastMode?: boolean | null;
  appliedUltracode?: boolean | null;
  idempotencyKey?: string;
}

export interface SessionSetRuntimeStateResult {
  sessionId: string;
  generation: number;
  version: number;
  applied: boolean;
}

export interface SessionGetRuntimeStateParams {
  sessionId: string;
}

export interface SessionGetRuntimeStateResult {
  runtimeState: unknown | null;
}

export interface SessionTitleAutoParams {
  sessionId: string;
}

export interface SessionTitleAutoResult {
  sessionId: string;
  title?: string;
}

export interface TasksInventoryGetParams {
  generation?: number;
  idempotencyKey?: string;
}

export interface TasksInventoryGetResult {
  inventory: unknown;
}

export interface TasksInventoryMarkStaleParams {
  sessionId?: string;
  idempotencyKey?: string;
}

export interface TasksInventoryMarkStaleResult {
  marked: number;
}

export interface TasksInventoryClearParams {
  sessionId?: string;
  idempotencyKey?: string;
}

export interface TasksInventoryClearResult {
  cleared: number;
}

export interface TerminalCreateParams {
  terminalId: string;
  deviceId: string;
  viewId: string;
  sessionId?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalCreateResult {
  terminalId: string;
  generation: number;
}

export interface TerminalAttachParams {
  terminalId: string;
  deviceId: string;
  viewId: string;
}

export interface TerminalAttachResult {
  terminalId: string;
  data: string;
}

export interface TerminalInputParams {
  terminalId: string;
  data: string;
}

export interface TerminalResizeParams {
  terminalId: string;
  cols: number;
  rows: number;
}

export type TerminalDetachReason = 'client_disconnect' | 'api_draining' | 'api_shutdown';

export interface TerminalDetachParams {
  terminalId: string;
  reason: TerminalDetachReason;
}

export interface TerminalTerminateParams {
  terminalId: string;
}

export interface TerminalListParams {
  generation?: number;
}

export interface TerminalListResult {
  terminals: Array<{ terminalId: string; generation: number }>;
}

export interface TerminalRelayAttachParams {
  apiBootId: string;
  generation: number;
}

export interface TerminalRelayHeartbeatParams {
  apiBootId: string;
  generation: number;
}

export interface TerminalRelayDetachParams {
  apiBootId: string;
  generation: number;
  reason?: string;
}

export interface OutboxPullParams {
  generation: number;
  afterSeq: number;
}

export interface OutboxPullResult {
  generation: number;
  events: OutboxEventEnvelope[];
  lastSeqObserved: number;
  eof: boolean;
  metaLastSeq?: number;
}

export interface OutboxAckParams {
  generation: number;
  appliedSeq: number;
  appliedCriticalSeq: number;
}

export interface OutboxDrainedParams {
  generation: number;
  observedThroughSeq: number;
  appliedCriticalSeq: number;
}

export interface OutboxNudgeParams {
  generation: number;
  reason: string;
}

export interface OutboxPendingReplayResult {
  generations: number[];
}

export interface OutboxDrainedReceipt {
  generation: number;
  outboxDrained: RunnerOutboxDrained;
  outboxPendingReplay: number[];
}

export interface RunnerRevokeDeviceParams {
  deviceId: string;
}

export interface RunnerDrainParams {
  generation: number;
  reason?: string;
}

export interface RunnerEnsureParams {
  targetRunnerBuildKey?: string;
}

export interface RunnerEnsureResult {
  generation: number;
  reused: boolean;
}

export interface RunnerShutdownParams {
  generation: number;
  reason?: string;
}

export interface InterruptedListResult {
  events: InterruptedEvent[];
}

export interface InterruptedSubscribeParams {
  apiBootId: string;
}

export interface InterruptedAckParams {
  eventId: string;
  apiBootId: string;
}

export interface InterruptedAckResult {
  eventId: string;
  acked: boolean;
}

export interface RunnerHandoffParams {
  generation?: number;
}

export interface RunnerHandoffAckParams {
  generation?: number;
  apiBootId?: string;
}

export interface ApiGoalReadParams {
  sessionId: string;
}

export interface ApiSessionContextReadParams {
  sessionId: string;
}

export interface SessionEffortReadParams {
  sessionId: string;
}

export interface SessionBusyQueryParams {
  sessionId: string;
}

export interface AttachmentsResolveParams {
  sessionId?: string;
  ids: string[];
}

export interface RunnerRpcMethodMap {
  [RUNNER_RPC_METHOD.runnerHello]: { params: RunnerHelloParams; result: RunnerHelloResult };
  [RUNNER_RPC_METHOD.runnerPing]: { params: RunnerPingParams; result: RunnerPingResult };
  [RUNNER_RPC_METHOD.runnerStats]: { params: RunnerStatsParams; result: RunnerStatsResult };
  [RUNNER_RPC_METHOD.runSubscribe]: { params: RunSubscribeParams; result: RunSubscribeResult };
  [RUNNER_RPC_METHOD.runStart]: { params: RunStartParams; result: RunStartResult };
  [RUNNER_RPC_METHOD.runStatus]: { params: RunStatusParams; result: RunStatusResult };
  [RUNNER_RPC_METHOD.runCommand]: { params: RunCommandParams; result: RunCommandResult };
  [RUNNER_RPC_METHOD.runResync]: { params: RunResyncParams; result: RunResyncResult };
  [RUNNER_RPC_METHOD.runnerOverview]: { params: RunnerOverviewParams; result: RunnerOverviewResult };
  [RUNNER_RPC_METHOD.runnerSessionQuery]: {
    params: RunnerSessionQueryParams;
    result: RunnerSessionQueryResult;
  };
  [RUNNER_RPC_METHOD.runnerDiagnostics]: {
    params: RunnerDiagnosticsParams;
    result: RunnerDiagnosticsResult;
  };
  [RUNNER_RPC_METHOD.sessionWaitIdle]: { params: SessionWaitIdleParams; result: SessionWaitIdleResult };
  [RUNNER_RPC_METHOD.sessionReleaseLiveRun]: {
    params: SessionReleaseLiveRunParams;
    result: SessionReleaseLiveRunResult;
  };
  [RUNNER_RPC_METHOD.exportLiveGap]: { params: ExportLiveGapParams; result: ExportLiveGapResult };
  [RUNNER_RPC_METHOD.exportMarkFlushed]: {
    params: ExportMarkFlushedParams;
    result: ExportMarkFlushedResult;
  };
  [RUNNER_RPC_METHOD.sessionSetRuntimeState]: {
    params: SessionSetRuntimeStateParams;
    result: SessionSetRuntimeStateResult;
  };
  [RUNNER_RPC_METHOD.sessionGetRuntimeState]: {
    params: SessionGetRuntimeStateParams;
    result: SessionGetRuntimeStateResult;
  };
  [RUNNER_RPC_METHOD.sessionTitleAuto]: { params: SessionTitleAutoParams; result: SessionTitleAutoResult };
  [RUNNER_RPC_METHOD.tasksInventoryGet]: {
    params: TasksInventoryGetParams;
    result: TasksInventoryGetResult;
  };
  [RUNNER_RPC_METHOD.tasksInventoryMarkStale]: {
    params: TasksInventoryMarkStaleParams;
    result: TasksInventoryMarkStaleResult;
  };
  [RUNNER_RPC_METHOD.tasksInventoryClear]: {
    params: TasksInventoryClearParams;
    result: TasksInventoryClearResult;
  };
  [RUNNER_RPC_METHOD.terminalCreate]: { params: TerminalCreateParams; result: TerminalCreateResult };
  [RUNNER_RPC_METHOD.terminalAttach]: { params: TerminalAttachParams; result: TerminalAttachResult };
  [RUNNER_RPC_METHOD.terminalInput]: { params: TerminalInputParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.terminalResize]: { params: TerminalResizeParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.terminalDetach]: { params: TerminalDetachParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.terminalTerminate]: { params: TerminalTerminateParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.terminalList]: { params: TerminalListParams; result: TerminalListResult };
  [RUNNER_RPC_METHOD.terminalRelayAttach]: {
    params: TerminalRelayAttachParams;
    result: Record<string, never>;
  };
  [RUNNER_RPC_METHOD.terminalRelayDetach]: {
    params: TerminalRelayDetachParams;
    result: Record<string, never>;
  };
  [RUNNER_RPC_METHOD.terminalRelayHeartbeat]: {
    params: TerminalRelayHeartbeatParams;
    result: Record<string, never>;
  };
  [RUNNER_RPC_METHOD.outboxPull]: { params: OutboxPullParams; result: OutboxPullResult };
  [RUNNER_RPC_METHOD.outboxAck]: { params: OutboxAckParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.outboxNudge]: { params: OutboxNudgeParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.outboxDrained]: { params: OutboxDrainedParams; result: OutboxDrainedReceipt };
  [RUNNER_RPC_METHOD.outboxPendingReplay]: {
    params: Record<string, never>;
    result: OutboxPendingReplayResult;
  };
  [RUNNER_RPC_METHOD.runnerRevokeDevice]: {
    params: RunnerRevokeDeviceParams;
    result: Record<string, never>;
  };
  [RUNNER_RPC_METHOD.runnerDrain]: { params: RunnerDrainParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.runnerEnsure]: { params: RunnerEnsureParams; result: RunnerEnsureResult };
  [RUNNER_RPC_METHOD.runnerShutdown]: { params: RunnerShutdownParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.interruptedList]: {
    params: Record<string, never>;
    result: InterruptedListResult;
  };
  [RUNNER_RPC_METHOD.interruptedSubscribe]: {
    params: InterruptedSubscribeParams;
    result: Record<string, never>;
  };
  [RUNNER_RPC_METHOD.interruptedAck]: { params: InterruptedAckParams; result: InterruptedAckResult };
  [RUNNER_RPC_METHOD.securityState]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.securityRefresh]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.securityRemoteStatus]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.apiGrantWrite]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.apiDrainWrite]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.apiReleaseWrite]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.apiActivateWriter]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.auditRecord]: { params: unknown; result: unknown };
  [RUNNER_RPC_METHOD.runnerHandoff]: { params: RunnerHandoffParams; result: Record<string, never> };
  [RUNNER_RPC_METHOD.runnerHandoffAck]: {
    params: RunnerHandoffAckParams;
    result: { acknowledged: true };
  };
  [RUNNER_RPC_METHOD.apiGoalRead]: { params: ApiGoalReadParams; result: { goal: unknown | null } };
  [RUNNER_RPC_METHOD.apiSessionContextRead]: {
    params: ApiSessionContextReadParams;
    result: { context: unknown };
  };
  [RUNNER_RPC_METHOD.sessionEffortRead]: {
    params: SessionEffortReadParams;
    result: { appliedEffort: string | null };
  };
  [RUNNER_RPC_METHOD.sessionBusyQuery]: {
    params: SessionBusyQueryParams;
    result: { sessionId: string; busy: boolean };
  };
  [RUNNER_RPC_METHOD.attachmentsResolve]: {
    params: AttachmentsResolveParams;
    result: { attachments: unknown[] };
  };
}

export type RunnerRpcParams<M extends RunnerRpcMethod> = RunnerRpcMethodMap[M]['params'];
export type RunnerRpcResult<M extends RunnerRpcMethod> = RunnerRpcMethodMap[M]['result'];
