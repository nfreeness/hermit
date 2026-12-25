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
  /** Prompt messages the fake CLI pulled from the SDK input stream. */
  delivered: Frame[];
  emitInitOnPrompt: boolean;
}

let fakeRun: FakeRun;

const initFrame: Frame = {
  type: 'system',
  subtype: 'init',
  session_id: 'sess-stage-1',
  cwd: process.cwd(),
};

const successResult: Frame = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  user_message_uuid: 'turn-stage-1',
  user_message_uuids: ['turn-stage-1'],
};

function makeRun(initial: Frame[], holdOpen: boolean, emitInitOnPrompt: boolean): FakeRun {
  let releaseMcp!: () => void;
  const mcpReady = new Promise<void>((resolve) => {
    releaseMcp = resolve;
  });
  return {
    frames: [],
    initial,
    holdOpen,
    wake: null,
    closed: false,
    mcpReady,
    releaseMcp,
    delivered: [],
    emitInitOnPrompt,
  };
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
  namedExports: {
    query: (args: { prompt?: AsyncIterable<Frame> }) => {
      const run = fakeRun;
      // The real SDK/CLI pulls the input stream in the background and only
      // emits `system init` after the first user message arrives.
      if (args.prompt) {
        void (async () => {
          try {
            for await (const message of args.prompt ?? []) {
              run.delivered.push(message);
              if (run.emitInitOnPrompt) {
                run.emitInitOnPrompt = false;
                pushFrames([initFrame]);
              }
            }
          } catch {
            /* the fake input closed */
          }
        })();
      }
      return fakeStream();
    },
  },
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

function endStream(): void {
  fakeRun.holdOpen = false;
  const wake = fakeRun.wake;
  fakeRun.wake = null;
  wake?.();
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => realSetImmediate(resolve));
  }
}

function launch(initial: Frame[], holdOpen: boolean, options: { emitInitOnPrompt?: boolean } = {}) {
  fakeRun = makeRun(initial, holdOpen, options.emitInitOnPrompt === true);
  const stages: RunStage[] = [];
  const emitted: Array<Record<string, any>> = [];
  const sessions: string[] = [];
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
    onSession: (sessionId: string) => sessions.push(sessionId),
    onStage: (stage) => stages.push(stage),
    onCapabilities: () => {},
    onContext: () => {},
    onGoal: () => {},
  });
  return { handle, stages, emitted, sessions, turnEnd };
}

test.before(() => {
  console.error = () => {};
});

test.after(() => {
  console.error = realConsoleError;
});

test('a Claude run prepares before delivery and handles init that arrives only after the prompt', async () => {
  const run = launch([], true, { emitInitOnPrompt: true });
  assert.deepEqual(run.stages, ['starting'], 'starting is reported with the launch');

  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing'], 'preparing covers the MCP wait before delivery');
  assert.equal(fakeRun.delivered.length, 0, 'the prompt stays held while MCP is still preparing');
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    false,
  );

  fakeRun.releaseMcp();
  await flush(8);
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);
  assert.equal(fakeRun.delivered.length, 1, 'the prompt is delivered once MCP preparation finishes');
  assert.equal(
    run.emitted.some((message) => message.type === 'session_started'),
    true,
  );
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    true,
  );
  assert.deepEqual(run.sessions, ['sess-stage-1']);

  pushFrames([successResult]);
  const end = await run.turnEnd;
  assert.equal(end.error, undefined);
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running'], 'no duplicate or backward reports');
  assert.equal(run.emitted.at(-1)?.type, 'turn_end');
});

test('system init arriving well after running still registers the session', async () => {
  const run = launch([], true);
  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing']);
  fakeRun.releaseMcp();
  await flush(8);
  assert.deepEqual(run.stages, ['starting', 'preparing', 'running']);
  assert.equal(fakeRun.delivered.length, 1);
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    false,
    'init has not arrived yet',
  );

  pushFrames([initFrame]);
  await flush();
  assert.equal(
    run.emitted.some((message) => message.type === 'session_started'),
    true,
  );
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    true,
  );
  assert.deepEqual(run.sessions, ['sess-stage-1']);

  pushFrames([successResult]);
  await run.turnEnd;
});

test('a stream that ends during MCP preparation never delivers the prompt', async () => {
  const run = launch([], true);
  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing']);
  endStream();
  const end = await run.turnEnd;
  assert.deepEqual(run.stages, ['starting', 'preparing']);
  assert.equal(fakeRun.delivered.length, 0);
  assert.equal(end.errorCode, 'process_ended');
  assert.equal(
    run.emitted.some((message) => message.type === 'session_init'),
    false,
  );
});

test('a stop during MCP preparation ends aborted without delivering the prompt', async () => {
  const run = launch([], true);
  await flush();
  assert.deepEqual(run.stages, ['starting', 'preparing']);
  run.handle.interrupt();
  const end = await run.turnEnd;
  assert.deepEqual(run.stages, ['starting', 'preparing']);
  assert.equal(end.aborted, true);
  assert.equal(fakeRun.delivered.length, 0);
});

test('a stop before preparation starts ends aborted without preparing or running', async () => {
  const run = launch([], true);
  run.handle.interrupt();
  const end = await run.turnEnd;
  assert.deepEqual(run.stages, ['starting']);
  assert.equal(end.aborted, true);
  assert.equal(fakeRun.delivered.length, 0);
});
