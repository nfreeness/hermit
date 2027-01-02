/**
 * Single source of truth for API<->Runner RPC method names (P2c skeleton).
 *
 * Names are frozen here so Runner, API and Supervisor never spell them
 * independently. `outboxPendingReplay` keeps the plan's literal spelling even
 * though other outbox methods are dotted; it is the Supervisor->API nudge/query
 * for generations waiting on final replay.
 */
export const RUNNER_RPC_METHOD = {
  runnerHello: 'runner.hello',
  runnerPing: 'runner.ping',
  runnerStats: 'runner.stats',

  runSubscribe: 'run.subscribe',
  runStart: 'run.start',
  runStatus: 'run.status',
  runCommand: 'run.command',
  runResync: 'run.resync',

  runnerOverview: 'runner.overview',
  runnerSessionQuery: 'runner.session.query',
  runnerDiagnostics: 'runner.diagnostics',

  sessionWaitIdle: 'session.waitIdle',
  sessionReleaseLiveRun: 'session.releaseLiveRun',
  exportLiveGap: 'export.liveGap',
  exportMarkFlushed: 'export.markFlushed',
  sessionSetRuntimeState: 'session.setRuntimeState',
  sessionGetRuntimeState: 'session.getRuntimeState',
  sessionTitleAuto: 'session.title.auto',

  tasksInventoryGet: 'tasks.inventory.get',
  tasksInventoryMarkStale: 'tasks.inventory.markStale',
  tasksInventoryClear: 'tasks.inventory.clear',

  terminalCreate: 'terminal.create',
  terminalAttach: 'terminal.attach',
  terminalInput: 'terminal.input',
  terminalResize: 'terminal.resize',
  terminalDetach: 'terminal.detach',
  terminalTerminate: 'terminal.terminate',
  terminalList: 'terminal.list',
  terminalRelayAttach: 'terminal.relayAttach',
  terminalRelayDetach: 'terminal.relayDetach',
  terminalRelayHeartbeat: 'terminal.relayHeartbeat',

  outboxPull: 'outbox.pull',
  outboxAck: 'outbox.ack',
  outboxNudge: 'outbox.nudge',
  outboxDrained: 'outbox.drained',
  outboxPendingReplay: 'outboxPendingReplay',

  runnerRevokeDevice: 'runner.revokeDevice',
  runnerDrain: 'runner.drain',
  runnerEnsure: 'runner.ensure',
  runnerShutdown: 'runner.shutdown',

  interruptedList: 'interrupted.list',
  interruptedSubscribe: 'interrupted.subscribe',
  interruptedAck: 'interrupted.ack',

  securityState: 'security.state',
  securityRefresh: 'security.refresh',
  securityRemoteStatus: 'security.remoteStatus',
  apiGrantWrite: 'api.grantWrite',
  apiDrainWrite: 'api.drainWrite',
  apiReleaseWrite: 'api.releaseWrite',
  apiActivateWriter: 'api.activateWriter',
  auditRecord: 'audit.record',

  runnerHandoff: 'runner.handoff',
  runnerHandoffAck: 'runner.handoff.ack',

  apiGoalRead: 'api.goal.read',
  apiSessionContextRead: 'api.session.context.read',
  sessionEffortRead: 'session.effort.read',
  sessionBusyQuery: 'session.busy.query',
  attachmentsResolve: 'attachments.resolve',
} as const;

export type RunnerRpcMethod = (typeof RUNNER_RPC_METHOD)[keyof typeof RUNNER_RPC_METHOD];

/** API->Runner requests that accept an `idempotencyKey` (TTL 10min / 4096 LRU). */
export const RUNNER_RPC_IDEMPOTENT_METHODS: readonly RunnerRpcMethod[] = [
  RUNNER_RPC_METHOD.runStart,
  RUNNER_RPC_METHOD.runCommand,
  RUNNER_RPC_METHOD.sessionSetRuntimeState,
  RUNNER_RPC_METHOD.exportMarkFlushed,
  RUNNER_RPC_METHOD.sessionReleaseLiveRun,
  RUNNER_RPC_METHOD.tasksInventoryGet,
  RUNNER_RPC_METHOD.tasksInventoryMarkStale,
  RUNNER_RPC_METHOD.tasksInventoryClear,
];

/** Runner->API reverse requests; only accepted while the API lease is `held`. */
export const RUNNER_RPC_REVERSE_METHODS: readonly RunnerRpcMethod[] = [
  RUNNER_RPC_METHOD.apiGoalRead,
  RUNNER_RPC_METHOD.apiSessionContextRead,
  RUNNER_RPC_METHOD.sessionEffortRead,
  RUNNER_RPC_METHOD.sessionBusyQuery,
  RUNNER_RPC_METHOD.attachmentsResolve,
];
