import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-run-startup-timeout-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { RunManager } = await import('./run-manager.js');
const { PromptStore } = await import('./system-prompts.js');
const { registerHarness } = await import('./registry.js');

const ALL_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'] as const;

registerHarness({
  backend: 'claude-code',
  features: [],
  permissionModes: ALL_MODES,
  builtinPrompts: [{ id: 'claude_code', kind: 'none' }],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('startup timeout tests pass their own startRun');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
} as never);

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface LogLine {
  bindings: Record<string, unknown>;
  msg: string;
  data?: Record<string, unknown>;
}

function fakeLog(bindings: Record<string, unknown> = {}, scope?: string) {
  const base = { ...bindings, ...(scope ? { module: scope } : {}) };
  const push = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    logs.push({ level, bindings: base, msg, data });
  };
  return {
    child(extra: Record<string, unknown> = {}, nextScope?: string) {
      return fakeLog({ ...base, ...extra }, nextScope ?? scope);
    },
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    debug: push('debug'),
    logAlways: push('info'),
  };
}

const logs: Array<LogLine & { level: string }> = [];

test('a startup timeout turn_end is recorded as failed with its error code and clears the stage', () => {
  const broadcasts: Array<Record<string, unknown>> = [];
  const activities: Array<{ sessionId: string; activity: unknown }> = [];
  let captured: Record<string, any> = {};
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      onSessionChanged: () => {},
      onSessionActivity: (sessionId: string, activity: unknown) => activities.push({ sessionId, activity }),
      onSessionStateChanged: () => {},
    } as never,
    ((options: Record<string, any>) => {
      captured = options;
      options.onStage?.('starting');
      return {
        runId: 'run-timeout',
        sessionId: null,
        abort: () => {},
        interrupt: () => {},
        steer: async () => 'steer-turn',
        setPermissionMode: async () => {},
        setModel: async () => {},
        answerPermission: () => true,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        tasks: {
          snapshot: () => [],
          refresh: async () => [],
          output: async () => null,
          runningCount: () => 0,
          liveCount: () => 0,
          stop: async () => 'gone' as const,
        },
      };
    }) as never,
    new PromptStore(),
    undefined,
    { log: fakeLog() as never },
  );
  const started = manager.start({
    runId: 'run-timeout',
    sessionId: null,
    cwd: stateDir,
    text: 'hi',
    turnUuid: 'turn-timeout',
    permissionMode: 'default',
    images: [],
  });
  assert.equal(started.ok, true);
  const entry = (manager as unknown as { runs: Map<string, Record<string, any>> }).runs.get('run-timeout')!;
  const emit = (message: ServerMsg) =>
    (manager as unknown as { emit: (entry: unknown, message: ServerMsg) => void }).emit(entry, message);

  emit({ type: 'session_started', runId: 'run-timeout', sessionId: 'session-timeout' });
  captured.onStage?.('preparing');
  assert.equal(entry.stage, 'preparing');

  emit({
    type: 'turn_end',
    runId: 'run-timeout',
    sessionId: 'session-timeout',
    error: '等待 Claude Code 启动超时，请稍后重试',
    errorCode: 'runtime_start_timeout',
    detail: 'prepare_timeout',
  });

  assert.equal(entry.status, 'idle');
  assert.equal(entry.stage, undefined, 'stage is cleared on turn_end');
  assert.equal(entry.aborted, false);
  assert.equal(entry.error, '等待 Claude Code 启动超时，请稍后重试');
  assert.ok(entry.endedAt);
  assert.equal(manager.snapshots()[0]?.stage, undefined);

  const turnEndBroadcast = broadcasts.find((message) => message.type === 'turn_end');
  assert.ok(turnEndBroadcast);
  assert.equal(turnEndBroadcast.errorCode, 'runtime_start_timeout');
  assert.equal(turnEndBroadcast.detail, 'prepare_timeout');
  assert.equal(turnEndBroadcast.aborted, undefined);

  const turnEndLogs = logs.filter((line) => line.msg === 'turn_end' && line.bindings.runId === 'run-timeout');
  assert.equal(turnEndLogs.length, 1);
  const log = turnEndLogs[0]!;
  assert.equal(log.data?.status, 'failed');
  assert.equal(log.data?.errorCode, 'runtime_start_timeout');
  assert.equal(log.data?.aborted, false);
  assert.equal(typeof log.data?.error, 'string');

  manager.shutdown();
});
