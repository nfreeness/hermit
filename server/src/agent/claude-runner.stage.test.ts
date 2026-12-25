import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import type { RunStage, ServerMsg } from '@hermit/protocol';

type Frame = Record<string, any>;

interface FakeRun {
  frames: Frame[];
  initial: Frame[];
  holdOpen: boolean;
  wake: (() => void) | null;
  closed: boolean;
  mcpReady: Promise<void>;
  releaseMcp: () => void;
}

let fakeRun: FakeRun;

function makeRun(initial: Frame[], holdOpen: boolean): FakeRun {
  let releaseMcp!: () => void;
  const mcpReady = new Promise<void>((resolve) => {
    releaseMcp = resolve;
  });
  return { frames: [], initial, holdOpen, wake: null, closed: false, mcpReady, releaseMcp };
}

function fakeStream() {
  const run = fakeRun;
  return {
    async *[Symbol.asyncIterator]() {
      let index = 0;
      while (true) {
        if (index < run.initial.length) {
          yield run.initial[index];
          index += 1;
          continue;
        }
        if (index < run.initial.length + run.frames.length) {
          yield run.frames[index - run.initial.length];
          index += 1;
          continue;
        }
        if (!run.holdOpen) return;
        await new Promise<void>((resolve) => {
          run.wake = resolve;
        });
        if (run.closed) return;
      }
    },
    return: async () => ({ done: true as const, value: undefined }),
    close: () => {
      run.closed = true;
      const wake = run.wake;
      run.wake = null;
      wake?.();
    },
    interrupt: async () => {},
    stopTask: async () => true,
    setPermissionMode: async () => {},
    setModel: async () => {},
    applyFlagSettings: async () => {},
    getContextUsage: async () => ({}),
    mcpServerStatus: async () => {
      await run.mcpReady;
      return [];
    },
    initializationResult: async () => ({ models: [], commands: [], agents: [] }),
    reinitialize: async () => null,
  };
}

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: { query: () => fakeStream() },
});

const { startClaudeRun } = await import('./claude-runner.js');

const realSetImmediate = globalThis.setImmediate;
const realConsoleError = console.error;

function pushFrames(frames: Frame[]): void {
  fakeRun.frames.push(...frames);
  const wake = fakeRun.wake;
  fakeRun.wake = null;
  wake?.();
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}

const initFrame: Frame = {
  type: 'system',
  subtype: 'init',
  session_id: 'sess-stage-1',
  cwd: process.cwd(),
};

function launch(initial: Frame[], holdOpen: boolean) {
  fakeRun = makeRun(initial, holdOpen);
  const stages: RunStage[] = [];
  const emitted: Array<Record<string, any>> = [];
  let settleEnd!: (message: Record<string, any>) => void;
  const turnEnd = new Promise<Record<string, any>>((resolve) => {
    settleEnd = resolve;
  });
  const handle = startClaudeRun({
    runId: 'run-stage-1',
    sessionId: null,
    backend: 'claude-code',
    cwd: process.cwd(),
    text: 'hi',
    prompt: { kind: 'none' },
    turnUuid: 'turn-stage-1',
    permissionMode: 'default',
    images: [],
    emit: (message: ServerMsg) => {
      emitted.push(message as unknown as Record<string, any>);
      if (message.type === 'turn_end') settleEnd(message as unknown as Record<string, any>);
    },
    onSession: () => {},
    onStage: (stage) => stages.push(stage),
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { handle, stages, emitted, turnEnd };
}

const successResult: Frame = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  user_message_uuid: 'turn-stage-1',
  user_message_uuids: ['turn-stage-1'],
};

test.before(() => {
  console.error = () => {};
});

test.after(() => {
  console.error = realConsoleError;
});

test('a Claude run reports starting, preparing after init, and running only after MCP is ready', async () => {
  const run = launch([initFrame], true);
  assert.deepEqual(run.stages, ['starting'], 'starting is reported synchronously');

  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing'], 'preparing follows the init frame');
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    true,
  );

  fakeRun.releaseMcp();
  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);

  pushFrames([successResult]);
  const end = await run.turnEnd;
  assert.equal(end.error, undefined);
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running'], 'no duplicate or backward reports');
  assert.equal(run.emitted.at(-1)?.type, 'turn_end');
});

test('a Claude stream that ends before init never prepares or releases the prompt', async () => {
  const run = launch([], false);
  const end = await run.turnEnd;
  assert.deepEqual(run.stages, ['starting']);
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    false,
  );
});

test('a stop before init ends aborted without reporting preparing or running', async () => {
  const run = launch([], true);
  run.handle.interrupt();
  const end = await run.turnEnd;
  assert.deepEqual(run.stages, ['starting']);
  assert.equal(end.aborted, true);
  assert.equal(fakeRun.frames.length, 0);
});
