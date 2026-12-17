import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  ClientMsg,
  ImageRef,
  InterruptedRun,
  PermissionMode,
  ServerErrorCode,
  ServerMsg,
  SessionActivity,
} from '@hermit/protocol';
import { isEffortLevel } from '@hermit/protocol';
import type { RunManager } from '../agent/run-manager.js';
import { SideQuestionManager } from '../agent/side-question.js';
import { PromptStoreError, type PromptStore } from '../agent/system-prompts.js';
import type { TranscriptSource } from '../agent/transcript.js';
import { backendOfSession, effortAllowedForBackend, permissionModesFor, supportsFeature } from '../agent/registry.js';
import { getCapabilities, allModelCaches } from '../agent/capabilities.js';
import { externalOwner, isExternallyHolding } from '../claude/session-registry.js';
import { getPreferences } from '../config.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import { getSessionState, setSessionModel } from '../state/app-state.js';
import { attachmentById } from '../state/attachments.js';
import { getTelemetry } from '../state/telemetry.js';
import { clientAddress, identityOf, isLocalRequest } from '../http/auth.js';
import { parseClientMessage } from './parse-client-message.js';
import { registeredProjectPath } from '../http/paths.js';
import {
  CONNECTION_TIMEOUT_MS,
  closeConnection,
  isLiveConnection,
  openConnection,
  setConnectionViewing,
  setConnectionVisible,
  touchConnection,
  type ConnectionRecord,
} from '../state/connections.js';
import { takeInterruptedRuns } from '../state/run-state.js';
import { errorMessage } from '../coded-error.js';
import { scopeOfFrame } from './session-scope.js';
import { sameSessionActivity } from '../agent/run-activity.js';

const HEARTBEAT_MS = 25_000;
/** Background-step summaries are coalesced per session instead of per token. */
const ACTIVITY_THROTTLE_MS = 1_200;
const CLIENT_TIMEOUT_MS = CONNECTION_TIMEOUT_MS;
const PERMISSION_MODES = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
]);

interface ClientState {
  lastSeen: number;
  record: ConnectionRecord;
  /** This connection asked for session-scoped streaming frames. */
  viewingOnly: boolean;
  /** Runs this connection started; they keep streaming even after a switch. */
  ownedRuns: Set<string>;
}

export class Hub {
  private wss = new WebSocketServer({ noServer: true });
  private clients = new Map<WebSocket, ClientState>();
  private heartbeat: NodeJS.Timeout;
  private revision = 0;
  private activityTimers = new Map<string, NodeJS.Timeout>();
  private activityPending = new Map<string, SessionActivity | null>();
  private activitySent = new Map<string, SessionActivity>();
  private runManager: RunManager;
  private interrupted: InterruptedRun[];
  private closed = false;

  constructor(
    runManager: RunManager,
    private transcript: TranscriptSource,
    private prompts: PromptStore,
    // Shared with `RunManager` through its `isSessionBusy` callback: the two
    // managers must agree on whether a side question owns a session.
    private sideQuestions: SideQuestionManager = new SideQuestionManager(),
  ) {
    this.runManager = runManager;
    this.interrupted = takeInterruptedRuns().map((run) => ({
      sessionId: run.sessionId,
      reason: 'server_restart' as const,
    }));
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  broadcast(message: ServerMsg): void {
    const payload = JSON.stringify(message);
    const scope = scopeOfFrame(message, (runId) => this.runManager.sessionForRun(runId));
    for (const [client, state] of this.clients) {
      if (message.type === 'run_removed') {
        const runId = (message as { runId?: unknown }).runId;
        if (typeof runId === 'string') state.ownedRuns?.delete(runId);
      }
      if (scope && state.viewingOnly) {
        const viewing = state.record.viewingSessionId;
        const inSession = scope.sessionId !== null && viewing === scope.sessionId;
        const ownsRun = scope.runId !== undefined && state.ownedRuns?.has(scope.runId) === true;
        if (!inSession && !ownsRun) continue;
      }
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch {
          /* ignore broken socket */
        }
      }
    }
  }

  private ownRun(ws: WebSocket, runId: string): void {
    const state = this.clients.get(ws);
    if (!state) return;
    state.ownedRuns ??= new Set();
    state.ownedRuns.add(runId);
  }

  /** Current listing revision, shared with `/api/sessions` responses. */
  currentRevision(): number {
    return this.revision;
  }

  send(client: WebSocket, message: ServerMsg): void {
    if (client.readyState !== WebSocket.OPEN) return;
    try {
      client.send(JSON.stringify(message));
    } catch {
      /* ignore broken socket */
    }
  }

  notifySessionsChanged(ids: string[]): void {
    this.revision += 1;
    this.broadcast({
      type: 'sessions_changed',
      revision: this.revision,
      ids: [...new Set(ids)],
    });
  }

  /** A subagent transcript appeared or grew; only its session's list changes. */
  notifySubagentsChanged(sessionId: string): void {
    this.broadcast({ type: 'subagents_changed', sessionId });
  }

  /**
   * Publish a live run's lightweight activity. Token-by-token text streams
   * collapse to at most one frame per throttle window per session; terminal
   * states (user input, background pause, run end) go out immediately so a
   * card or cleared spinner never waits behind the timer.
   */
  notifySessionActivity(sessionId: string, activity: SessionActivity | null): void {
    if (this.closed) return;
    this.activityPending.set(sessionId, activity);
    const immediate = activity === null || activity.kind === 'waiting' || !this.activitySent.has(sessionId);
    if (immediate) {
      this.flushSessionActivity(sessionId);
      return;
    }
    if (this.activityTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.activityTimers.delete(sessionId);
      this.flushSessionActivity(sessionId);
    }, ACTIVITY_THROTTLE_MS);
    timer.unref?.();
    this.activityTimers.set(sessionId, timer);
  }

  private flushSessionActivity(sessionId: string): void {
    const timer = this.activityTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.activityTimers.delete(sessionId);
    }
    if (!this.activityPending.has(sessionId)) return;
    const activity = this.activityPending.get(sessionId) ?? null;
    this.activityPending.delete(sessionId);
    const sent = this.activitySent.get(sessionId);
    if (activity === null) {
      if (sent === undefined) return;
      this.activitySent.delete(sessionId);
      this.broadcast({ type: 'session_activity', sessionId, activity: null });
      return;
    }
    if (sent && sameSessionActivity(sent, activity)) return;
    this.activitySent.set(sessionId, activity);
    this.broadcast({ type: 'session_activity', sessionId, activity });
  }

  /**
   * The directory a session belongs to: the transcript when it exists, then
   * the live run, then Hermit's own origin record. A run-created session can
   * be addressed before the runtime writes anything the transcript read model
   * lists.
   */
  private sessionDirectory(sessionId: string): string | null {
    return (
      this.transcript.getSession(sessionId)?.summary.projectPath ??
      this.runManager.sessionCwd(sessionId) ??
      getSessionState(sessionId).projectPath ??
      null
    );
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  close(): void {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const timer of this.activityTimers.values()) clearTimeout(timer);
    this.activityTimers.clear();
    this.activityPending.clear();
    this.activitySent.clear();
    this.sideQuestions.close();
    for (const client of [...this.clients.keys()]) {
      this.dropClient(client);
      try {
        client.close(1001, 'server shutdown');
      } catch {
        /* ignore */
      }
    }
    this.wss.close();
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const record = openConnection({
      kind: 'chat',
      deviceId: identityOf(req)?.deviceId ?? null,
      address: clientAddress(req) ?? null,
      local: isLocalRequest(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      close: () => ws.close(1013, 'too many connections'),
    });
    this.clients.set(ws, { lastSeen: Date.now(), record, viewingOnly: false, ownedRuns: new Set() });

    const pendingGoals = this.runManager.pendingGoalSessionIds();
    const hello: ServerMsg = {
      type: 'hello',
      tokenRequired: true,
      revision: this.revision,
      runs: this.runManager.snapshots(),
      approvals: this.runManager.pendingApprovals(),
      questions: this.runManager.pendingQuestions(),
      telemetry: getTelemetry(),
      models: allModelCaches(),
      preferences: getPreferences(),
      queues: this.runManager.allQueues(),
      ...(pendingGoals.length > 0 ? { goalPending: pendingGoals } : {}),
      interrupted: this.interrupted,
      serverTime: serverNow(),
      timeZone: SERVER_TIME_ZONE,
    };
    this.send(ws, hello);

    ws.on('message', (raw) => {
      this.touch(ws);
      // The socket is a wire boundary: TypeScript types do not validate JSON.
      const message = parseClientMessage(raw.toString());
      if (!message) return;
      void this.onMessage(ws, message);
    });

    ws.on('pong', () => this.touch(ws));

    ws.on('close', () => this.dropClient(ws));
    ws.on('error', () => this.dropClient(ws));
  }

  /**
   * Revoke one key: stop the runs it started, then close its sockets. Order
   * matters for the same reason as token rotation — the key is already gone
   * when the sockets close, so a reconnect cannot come back.
   */
  disconnectDevice(deviceId: string, code = 4002, reason = 'device revoked'): { closed: number; runs: number } {
    // The run manager owns attribution: a run can outlive the socket that
    // started it (queued messages are released later), so "which key started
    // this" has to live on the run, not on the connection. Teardown is
    // exception-safe: a run that fails to abort must not keep the key's
    // sockets open (the key is already gone from disk by now).
    let runs = 0;
    try {
      runs = this.runManager.abortDevice(deviceId);
      this.runManager.dropQueuedByDevice(deviceId);
    } catch (error) {
      console.error('[ws] 撤销设备时中止运行失败', error);
    }

    let closed = 0;
    for (const [ws, state] of [...this.clients]) {
      if (state.record.deviceId !== deviceId) continue;
      this.dropClient(ws);
      closed += 1;
      try {
        ws.close(code, reason);
      } catch {
        /* ignore */
      }
    }
    return { closed, runs };
  }

  private touch(ws: WebSocket): void {
    const state = this.clients.get(ws);
    if (!state) return;
    state.lastSeen = Date.now();
    touchConnection(state.record);
  }

  private dropClient(ws: WebSocket): void {
    const state = this.clients.get(ws);
    if (!state) return;
    this.clients.delete(ws);
    closeConnection(state.record);
  }

  private tick(): void {
    const now = Date.now();
    for (const [client, state] of this.clients) {
      if (now - state.lastSeen > CLIENT_TIMEOUT_MS) {
        this.dropClient(client);
        try {
          client.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      this.send(client, { type: 'ping', t: now });
    }
  }

  private fail(
    ws: WebSocket,
    message: string,
    extra?: {
      runId?: string;
      requestId?: string;
      sessionId?: string;
      rejected?: boolean;
      code?: ServerErrorCode;
      detail?: string;
    },
  ): void {
    this.send(ws, {
      type: 'error',
      ...(extra?.runId ? { runId: extra.runId } : {}),
      ...(extra?.requestId ? { requestId: extra.requestId } : {}),
      ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
      ...(extra?.rejected ? { rejected: true } : {}),
      ...(extra?.code ? { code: extra.code } : {}),
      ...(extra?.detail ? { detail: extra.detail } : {}),
      message,
    });
  }

  /** A run the server never accepted: the client drops it and restores input. */
  private reject(ws: WebSocket, message: string, runId: string, code?: ServerErrorCode): void {
    this.fail(ws, message, { runId, rejected: true, ...(code ? { code } : {}) });
  }

  /**
   * A message named a session nothing can resolve. It is rejected before it
   * reaches the transcript or the run manager, so neither keeps a record; this
   * line is the only place the next occurrence can be identified from.
   */
  private logMissingSession(ws: WebSocket, kind: string, sessionId: string): void {
    const device = this.clients.get(ws)?.record.deviceId ?? 'unknown';
    // The id comes from the client: bound it and let JSON escape control
    // characters so a crafted id cannot forge or bloat the log line.
    const label = JSON.stringify(sessionId.slice(0, 200));
    console.warn(`[ws] session_missing kind=${kind} session=${label} device=${device}`);
  }

  private async onMessage(ws: WebSocket, message: ClientMsg): Promise<void> {
    // A message can already be buffered when the socket is dropped (revoked,
    // rotated, evicted). The close frame is asynchronous, so re-check here:
    // a revoked key must not start a run in that window. The registry check
    // covers eviction, where the hub still holds the socket until the close
    // handshake finishes.
    if (!this.clients.has(ws)) return;
    const state = this.clients.get(ws);
    if (state && !isLiveConnection(state.record)) return;
    switch (message.type) {
      case 'ping':
        this.send(ws, { type: 'pong', t: message.t });
        return;
      case 'pong':
        return;
      case 'client_state': {
        const state = this.clients.get(ws);
        if (!state) return;
        const previousViewing = state.record.viewingSessionId;
        setConnectionVisible(state.record, message.visible === true);
        if (typeof message.viewingOnly === 'boolean') state.viewingOnly = message.viewingOnly;
        // Older clients send visibility only; they must not clear the session
        // another part of this page reported.
        if (typeof message.sessionId === 'string' && message.sessionId.length <= 200) {
          setConnectionViewing(state.record, message.sessionId);
        } else if (message.sessionId === null) {
          setConnectionViewing(state.record, null);
        }
        // A client opting into scoped frames skipped the stream while it was
        // elsewhere (or while hidden); catch it up on the live runs of the
        // session it just opened.
        const viewing = state.record.viewingSessionId;
        if (state.viewingOnly && typeof viewing === 'string' && viewing !== previousViewing) {
          const runs = this.runManager.liveSnapshots(viewing);
          if (runs.length > 0) this.send(ws, { type: 'run_snapshot', runs });
          const goalFrames = this.runManager.viewingGoalFrames?.(viewing) ?? [];
          for (const frame of goalFrames) this.send(ws, frame);
        }
        return;
      }
      case 'run':
        this.startRun(ws, message);
        return;
      case 'permission_answer': {
        const ok = this.runManager.answerPermission(
          message.requestId,
          message.allow,
          message.remember === true,
          message.message,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok)
          this.fail(ws, '这条权限请求已失效', { requestId: message.requestId, code: 'permission_request_expired' });
        return;
      }
      case 'question_answer': {
        const ok = this.runManager.answerQuestion(
          message.requestId,
          message.answers,
          message.annotations,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok) this.fail(ws, '这个问题已失效', { requestId: message.requestId, code: 'question_expired' });
        return;
      }
      case 'question_reject': {
        const ok = this.runManager.rejectQuestion(
          message.requestId,
          message.kind,
          message.answers,
          message.annotations,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok) this.fail(ws, '这个问题已失效', { requestId: message.requestId, code: 'question_expired' });
        return;
      }
      case 'approval_answer': {
        const result = await this.runManager.answerApproval(
          message.approvalId,
          message.approved,
          message.message,
          message.optionId,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!result.ok) this.fail(ws, result.error, { requestId: message.approvalId, code: result.code });
        return;
      }
      case 'set_permission_mode': {
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          this.fail(ws, '未知的权限模式', { runId: message.runId, code: 'permission_mode_unknown' });
          return;
        }
        try {
          const result = await this.runManager.setPermissionMode(message.runId, message.permissionMode);
          if (!result.ok) {
            this.fail(ws, result.error, { runId: message.runId, code: result.code });
          }
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
          });
        }
        return;
      }
      case 'set_session_mode': {
        if (typeof message.sessionId !== 'string' || !message.sessionId) {
          this.fail(ws, '会话不存在', { code: 'session_missing' });
          return;
        }
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          this.fail(ws, '未知的权限模式', { sessionId: message.sessionId, code: 'permission_mode_unknown' });
          return;
        }
        try {
          const result = await this.runManager.setSessionMode(message.sessionId, message.permissionMode);
          if (!result.ok) {
            this.fail(ws, result.error, { sessionId: message.sessionId, code: result.code });
            return;
          }
          this.notifySessionsChanged([message.sessionId]);
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            sessionId: message.sessionId,
          });
        }
        return;
      }
      case 'exit_plan': {
        const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
        const runId = typeof message.runId === 'string' && message.runId ? message.runId : null;
        try {
          const result = await this.runManager.exitPlan(sessionId, runId);
          if (!result.ok) {
            this.fail(ws, result.error, {
              ...(runId ? { runId } : {}),
              ...(sessionId ? { sessionId } : {}),
              code: result.code,
            });
            return;
          }
          const changed = sessionId ?? (runId ? this.runManager.sessionForRun(runId) : null);
          if (changed) this.notifySessionsChanged([changed]);
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            ...(runId ? { runId } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
        }
        return;
      }
      case 'set_model': {
        if (typeof message.model !== 'string' || !message.model) {
          this.fail(ws, '模型不能为空', { runId: message.runId, code: 'model_required' });
          return;
        }
        try {
          const ok = await this.runManager.setModel(message.runId, message.model);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换模型', { runId: message.runId, code: 'run_not_active' });
            return;
          }
          const sessionId = this.runManager.sessionForRun(message.runId);
          if (sessionId) {
            void setSessionModel(sessionId, message.model).catch((error) => {
              console.warn('[state] 保存会话模型失败', error);
            });
            this.notifySessionsChanged([sessionId]);
          }
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
          });
        }
        return;
      }
      case 'set_effort': {
        const runBackend = this.runManager.runBackend(message.runId);
        if (
          message.effort !== null &&
          (!isEffortLevel(message.effort) ||
            (runBackend !== null && !effortAllowedForBackend(runBackend, message.effort)))
        ) {
          this.fail(ws, '未知的推理等级', { runId: message.runId, code: 'effort_level_unknown' });
          return;
        }
        try {
          const ok = await this.runManager.setEffort(message.runId, message.effort);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换推理等级', {
              runId: message.runId,
              code: 'run_not_active',
            });
            return;
          }
          // RunManager persists preferred/applied through onEffortChanged and
          // notifies the read model; a second write here would race that one.
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
            code: 'effort_state_unknown',
          });
        }
        return;
      }
      case 'refresh_capabilities': {
        const cwd = registeredProjectPath(message.cwd, () => this.transcript.knownProjectPaths());
        if (!cwd) {
          this.fail(ws, '请选择一个已添加的项目', { code: 'project_required' });
          return;
        }
        try {
          const refreshed = await this.runManager.refreshCapabilities(cwd, message.runId);
          if (!refreshed) {
            const backend = message.backend ?? 'claude-code';
            const cached = getCapabilities(cwd, backend);
            this.send(ws, { type: 'models_update', backend, cwd, models: cached.models });
            this.send(ws, { type: 'commands_update', backend, cwd, commands: cached.commands });
            if (cached.models.length === 0) {
              this.fail(ws, '需要先发送一轮消息才能获取模型列表', { code: 'models_need_turn' });
            }
          }
        } catch (error) {
          this.fail(ws, errorMessage(error));
        }
        return;
      }
      case 'side_question': {
        // A live run or Hermit's origin record can own the id before the
        // transcript is readable; its directory is what the side question has
        // to run beside.
        const sessionPath = this.sessionDirectory(message.sessionId);
        if (!sessionPath) {
          this.logMissingSession(ws, 'side_question', message.sessionId);
          this.fail(ws, '会话不存在', { requestId: message.requestId, code: 'session_missing' });
          return;
        }
        // Side questions resume the session through the Claude SDK. A session
        // whose runtime does not declare that capability must be told here,
        // not by a driver failure after the panel already started spinning.
        const sideBackend =
          this.runManager.sessionBackend(message.sessionId) ?? backendOfSession(message.sessionId) ?? 'claude-code';
        if (!supportsFeature(sideBackend, 'sideQuestion')) {
          this.broadcast({
            type: 'side_done',
            requestId: message.requestId,
            sessionId: message.sessionId,
            error: '这个运行时不支持侧边提问',
            code: 'side_question_unsupported',
          });
          return;
        }
        const cwd = registeredProjectPath(sessionPath || message.cwd, () => this.transcript.knownProjectPaths());
        if (!cwd) {
          this.fail(ws, '会话所属项目不在列表中', {
            requestId: message.requestId,
            code: 'session_project_missing',
          });
          return;
        }
        if (!message.text.trim()) {
          this.fail(ws, '问题不能为空', { requestId: message.requestId, code: 'question_required' });
          return;
        }
        let prompt: ReturnType<typeof this.prompts.bindingForRun>['resolved'];
        try {
          prompt = this.prompts.bindingForRun({ sessionId: message.sessionId, backend: sideBackend }).resolved;
        } catch (error) {
          // The client already added the optimistic side-chat entry when it
          // sent this request. Only `side_done` clears its pending state, so a
          // bare error frame would leave the panel spinning forever.
          const messageText = error instanceof Error ? error.message : '系统提示词不可用';
          this.broadcast({
            type: 'side_done',
            requestId: message.requestId,
            sessionId: message.sessionId,
            error: messageText,
            code: error instanceof PromptStoreError ? error.code : 'system_prompt_unknown',
            detail: messageText,
          });
          return;
        }
        void this.sideQuestions
          .ask(
            {
              requestId: message.requestId,
              sessionId: message.sessionId,
              cwd: sessionPath || cwd,
              text: message.text.trim(),
              prompt,
            },
            (payload) => this.broadcast(payload),
            () => this.runManager.isRunning(message.sessionId),
          )
          .catch(() => {
            /* ask reports its own failures through side_done */
          })
          .finally(() => {
            // A queued message may have been held back by this side question;
            // the side writer is gone now, so let the queue run. The hub is
            // closed during shutdown, when starting new work is wrong.
            if (!this.closed) this.runManager.flushIdleExternalQueues();
          });
        return;
      }
      case 'abort': {
        if (
          !this.runManager.abort(message.runId, {
            hard: message.hard === true,
            reason: 'client',
          })
        ) {
          this.fail(ws, '运行已结束', { runId: message.runId, code: 'run_not_active' });
        }
        return;
      }
      case 'stop_task': {
        const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : '';
        if (!taskId) {
          this.fail(ws, '无效的任务 id', { runId: message.runId, code: 'task_id_invalid' });
          return;
        }
        try {
          const outcome = await this.runManager.stopTask(message.runId, taskId);
          if (outcome === 'gone') {
            this.fail(ws, '这个任务已经结束', { runId: message.runId, code: 'task_ended' });
          } else if (outcome === 'unsupported') {
            this.fail(ws, '这个运行时不能停止这个任务', {
              runId: message.runId,
              code: 'task_stop_unsupported',
            });
          }
        } catch (error) {
          this.fail(ws, error instanceof Error ? error.message : '停止任务失败', {
            runId: message.runId,
            code: 'task_stop_failed',
          });
        }
        return;
      }
      case 'interject': {
        const ack = (extra: {
          itemId?: string;
          runId?: string;
          sessionId?: string;
          error?: string;
          code?: ServerErrorCode;
          detail?: string;
        }) => this.send(ws, { type: 'queue_ack', clientId: message.clientId, ...extra });
        const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
        // The transcript can lag behind the id a live run or Hermit's origin
        // record already owns; their directory stands in for the transcript's.
        const sessionPath = sessionId ? this.sessionDirectory(sessionId) : null;
        if (sessionId && !sessionPath) {
          this.logMissingSession(ws, 'interject', sessionId);
          ack({ error: '会话不存在', code: 'session_missing' });
          return;
        }
        // A session owns its directory: the next turn runs where the transcript
        // was written, whatever cwd this client happens to be showing. Only a
        // draft, which has no transcript yet, chooses its project here.
        const cwd = registeredProjectPath(sessionPath ?? message.cwd, () => this.transcript.knownProjectPaths());
        if (!cwd) {
          ack({
            error: sessionId ? '会话所属项目不在列表中' : '请选择一个已添加的项目',
            code: sessionId ? 'session_project_missing' : 'project_required',
          });
          return;
        }
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          ack({ error: '未知的权限模式', code: 'permission_mode_unknown' });
          return;
        }
        if (message.effort !== undefined && message.effort !== null && !isEffortLevel(message.effort)) {
          ack({ error: '推理等级无效', code: 'effort_level_unknown' });
          return;
        }
        const requested = Array.isArray(message.images) ? message.images : [];
        if (requested.length > 10) {
          ack({ error: '一次最多附带 10 张图片', code: 'attachments_limit' });
          return;
        }
        const images: ImageRef[] = [];
        for (const id of [...new Set(requested)]) {
          if (typeof id !== 'string') {
            ack({ error: '无效的图片引用', code: 'attachment_ref_invalid' });
            return;
          }
          const image = attachmentById(id);
          if (!image) {
            ack({ error: '图片附件不存在，请重新上传', code: 'attachment_missing' });
            return;
          }
          images.push(image);
        }
        if (!message.text.trim() && images.length === 0) {
          ack({ error: '消息不能为空', code: 'message_required' });
          return;
        }
        const runId = typeof message.runId === 'string' && message.runId ? message.runId : null;
        // A draft has no session id to match the viewing filter, so its new run
        // must be owned before the manager can emit its first frame. The id is
        // only kept when interject reports it as the run it actually started.
        const newRunId = sessionId ? null : randomUUID();
        if (newRunId) this.ownRun(ws, newRunId);
        const result = await this.runManager.interject({
          ...(typeof message.clientId === 'string' && message.clientId ? { clientId: message.clientId } : {}),
          sessionId,
          ...(runId ? { runId } : {}),
          ...(newRunId ? { newRunId } : {}),
          cwd,
          text: message.text,
          ...(Array.isArray(message.parts) && message.parts.length > 0 ? { parts: message.parts } : {}),
          images,
          permissionMode: message.permissionMode,
          ...(message.planBaseMode !== undefined ? { planBaseMode: message.planBaseMode } : {}),
          ...(typeof message.model === 'string' && message.model.trim() ? { model: message.model.trim() } : {}),
          ...(message.effort !== undefined ? { effort: message.effort } : {}),
          ...(!sessionId && typeof message.systemPromptId === 'string' && message.systemPromptId
            ? { systemPromptId: message.systemPromptId }
            : {}),
          mode: message.mode === 'queue' ? 'queue' : 'now',
          deviceId: this.clients.get(ws)?.record.deviceId ?? null,
        });
        if (!result.ok) {
          if (newRunId) this.clients.get(ws)?.ownedRuns?.delete(newRunId);
          ack({
            error: result.error,
            code: result.code,
            ...(sessionId ? { sessionId } : {}),
            ...(result.code === 'queue_start_failed' ? { detail: result.error } : {}),
          });
        } else {
          const queueMode = message.mode === 'queue';
          const startedOwn = Boolean(newRunId) && result.runId === newRunId;
          // A queued draft item keeps the preallocated id for its connection
          // until it eventually starts a run; only a steer into another run
          // releases the reservation now. A queue submission can dispatch an
          // earlier item that has its own id, which is not this request's run.
          if (newRunId && result.runId && result.runId !== newRunId && !queueMode) {
            this.clients.get(ws)?.ownedRuns?.delete(newRunId);
          }
          // Only the run the manager reports is real: the client-supplied
          // `message.runId` names the target it asked for, which may have been
          // overridden by the session or have expired; owning it could expose
          // an unrelated live run.
          if (result.runId && (!queueMode || !newRunId || startedOwn)) {
            const runSession = sessionId === null ? null : this.runManager.sessionForRun(result.runId);
            if (sessionId === null || runSession === sessionId) this.ownRun(ws, result.runId);
          }
          ack({
            ...(result.itemId ? { itemId: result.itemId } : {}),
            ...(result.runId ? { runId: result.runId } : {}),
          });
        }
        return;
      }
      case 'queue_edit': {
        if (!message.text.trim()) {
          this.fail(ws, '排队消息不能为空', { code: 'queued_message_required' });
          return;
        }
        if (!this.runManager.queueEdit(message.sessionId, message.runId ?? null, message.itemId, message.text)) {
          this.fail(ws, '这条排队消息已失效', { code: 'queued_message_expired' });
        }
        return;
      }
      case 'queue_remove': {
        if (!this.runManager.queueRemove(message.sessionId, message.runId ?? null, message.itemId)) {
          this.fail(ws, '这条排队消息已失效', { code: 'queued_message_expired' });
        }
        return;
      }
      case 'queue_send_now': {
        const sent = await this.runManager.queueSendNow(message.sessionId, message.runId ?? null, message.itemId);
        if (!sent.ok) {
          this.fail(ws, sent.error, {
            code: sent.code,
            ...(message.sessionId ? { sessionId: message.sessionId } : {}),
            ...(sent.code === 'queue_start_failed' || sent.code.startsWith('system_prompt_')
              ? { detail: sent.error }
              : {}),
          });
        } else if (sent.runId) {
          const runSession = message.sessionId ? this.runManager.sessionForRun(sent.runId) : null;
          if (message.sessionId && runSession === message.sessionId) this.ownRun(ws, sent.runId);
          else if (!message.sessionId) this.ownRun(ws, sent.runId);
        }
        return;
      }
      case 'queue_resume': {
        this.runManager.queueResume(message.sessionId, message.runId ?? null);
        return;
      }
      case 'queue_clear': {
        this.runManager.queueClear(message.sessionId, message.runId ?? null);
        return;
      }
      default:
        return;
    }
  }

  private startRun(ws: WebSocket, message: Extract<ClientMsg, { type: 'run' }>): void {
    if (typeof message.runId !== 'string' || !message.runId || message.runId.length > 120) {
      this.fail(ws, '无效的运行 id', { code: 'run_id_invalid' });
      return;
    }
    const text = typeof message.text === 'string' ? message.text : '';
    const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
    // The CLI announces the id at init and writes the transcript at prompt
    // delivery. A client that already adopted the id can send in between; the
    // live run or Hermit's origin record still owns the directory, so the
    // message is not for a missing session.
    const sessionPath = sessionId ? this.sessionDirectory(sessionId) : null;
    if (sessionId && !sessionPath) {
      this.logMissingSession(ws, 'run', sessionId);
      this.reject(ws, '会话不存在', message.runId, 'session_missing');
      return;
    }
    // A session owns its directory: resuming runs where the transcript was
    // written, whatever cwd this client happens to be showing. A draft has no
    // transcript yet, so it names its project here.
    const cwd = registeredProjectPath(sessionPath ?? message.cwd, () => this.transcript.knownProjectPaths());
    if (!cwd) {
      this.reject(
        ws,
        sessionId ? '会话所属项目不在列表中' : '请选择一个已添加的项目',
        message.runId,
        sessionId ? 'session_project_missing' : 'project_required',
      );
      return;
    }
    if (!PERMISSION_MODES.has(message.permissionMode)) {
      this.reject(ws, '未知的权限模式', message.runId, 'permission_mode_unknown');
      return;
    }
    // A runtime that has no such mode must not silently run with different
    // semantics: the composer only offers a backend's own modes, and a stale
    // client that still sends another is told so.
    const backend = sessionId
      ? (this.runManager.sessionBackend(sessionId) ?? backendOfSession(sessionId) ?? 'claude-code')
      : (message.backend ?? 'claude-code');
    if (!permissionModesFor(backend).includes(message.permissionMode)) {
      this.reject(ws, '这个运行时不支持该权限模式', message.runId, 'permission_mode_unknown');
      return;
    }

    const images: ImageRef[] = [];
    const requested = Array.isArray(message.images) ? message.images : [];
    if (requested.length > 10) {
      this.reject(ws, '一次最多附带 10 张图片', message.runId, 'attachments_limit');
      return;
    }
    for (const id of [...new Set(requested)]) {
      if (typeof id !== 'string') {
        this.reject(ws, '无效的图片引用', message.runId, 'attachment_ref_invalid');
        return;
      }
      const image = attachmentById(id);
      if (!image) {
        this.reject(ws, '图片附件不存在，请重新上传', message.runId, 'attachment_missing');
        return;
      }
      images.push(image);
    }

    if (!text.trim() && images.length === 0) {
      this.reject(ws, '消息不能为空', message.runId, 'message_required');
      return;
    }

    if (sessionId && isExternallyHolding(sessionId)) {
      const source = externalOwner(sessionId)?.source;
      const where = source === 'desktop' ? 'Claude Desktop' : source === 'terminal' ? '终端' : '别处';
      this.reject(ws, `该会话正在${where}运行，请先在那里结束或退出`, message.runId, 'session_busy');
      return;
    }

    const model = typeof message.model === 'string' && message.model.trim() ? message.model.trim() : undefined;
    if (message.effort !== undefined && message.effort !== null && !isEffortLevel(message.effort)) {
      this.reject(ws, '推理等级无效', message.runId, 'effort_level_unknown');
      return;
    }

    const clientState = this.clients.get(ws);
    const alreadyOwned = clientState?.ownedRuns?.has(message.runId) ?? false;
    // The first run events are broadcast during `start`; the creating
    // connection must be recognized as their owner before that happens.
    this.ownRun(ws, message.runId);
    const result = this.runManager.start({
      runId: message.runId,
      sessionId,
      ...(message.backend === 'codex' || message.backend === 'claude-code' ? { backend: message.backend } : {}),
      cwd,
      text,
      ...(Array.isArray(message.parts) && message.parts.length > 0 ? { parts: message.parts } : {}),
      permissionMode: message.permissionMode,
      ...(message.planBaseMode !== undefined ? { planBaseMode: message.planBaseMode } : {}),
      images,
      ...(typeof message.uuid === 'string' && message.uuid ? { turnUuid: message.uuid } : {}),
      ...(model ? { model } : {}),
      ...(message.effort !== undefined ? { effort: message.effort } : {}),
      ...(typeof message.systemPromptId === 'string' && message.systemPromptId
        ? { systemPromptId: message.systemPromptId }
        : {}),
      ...(typeof message.resumeSessionAt === 'string' && message.resumeSessionAt
        ? { resumeSessionAt: message.resumeSessionAt }
        : {}),
      ...(typeof message.editFrom === 'string' &&
      message.editFrom &&
      typeof message.resumeSessionAt === 'string' &&
      message.resumeSessionAt
        ? {
            editFrom: message.editFrom,
            ...(typeof message.editFromAt === 'string' && message.editFromAt ? { editFromAt: message.editFromAt } : {}),
          }
        : {}),
      deviceId: this.clients.get(ws)?.record.deviceId ?? null,
    });
    if (!result.ok) {
      if (!alreadyOwned) clientState?.ownedRuns?.delete(message.runId);
      this.reject(ws, result.error, message.runId, result.code);
      return;
    }
    this.ownRun(ws, message.runId);

    // A brand-new run's cwd may not have been queried before; seed the
    // per-project capabilities so model/command pickers have something.
    const cached = getCapabilities(cwd, backend);
    if (cached.models.length > 0 || cached.commands.length > 0) {
      this.send(ws, {
        type: 'models_update',
        backend,
        cwd,
        models: cached.models,
      });
      this.send(ws, {
        type: 'commands_update',
        backend,
        cwd,
        commands: cached.commands,
      });
    }
  }
}
