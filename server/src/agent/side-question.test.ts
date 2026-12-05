import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

/**
 * A side question owns its session until it settles. If the runtime never
 * answers, the watchdog has to abort it and release the session; otherwise
 * every later send and queued message is refused with no UI recovery.
 */
const hangUntilAborted = (options: { abortController: AbortController }) =>
  (async function* () {
    await new Promise<void>((_, reject) => {
      options.abortController.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  })();

let mode: 'hang' | 'result' = 'hang';

mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (input: { options: { abortController: AbortController } }) => {
      if (mode === 'result') {
        return (async function* () {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: '答案' }] } };
          yield { type: 'result', subtype: 'success', result: '答案' };
        })();
      }
      return hangUntilAborted(input.options);
    },
  },
});

const { SideQuestionManager } = await import('./side-question.js');

/** The watchdog timer is unref'd in production; keep the test loop alive. */
async function keepAlive<T>(promise: Promise<T>): Promise<T> {
  const timer = setInterval(() => {}, 1_000);
  try {
    return await promise;
  } finally {
    clearInterval(timer);
  }
}

test('a side question that never settles times out and releases the session', async () => {
  mode = 'hang';
  const manager = new SideQuestionManager(30);
  const messages: Array<Record<string, unknown>> = [];
  const started = Date.now();
  await keepAlive(
    manager.ask(
      { requestId: 'side-timeout', sessionId: 'session-side-timeout', cwd: process.cwd(), text: 'why?' },
      (message) => messages.push(message as unknown as Record<string, unknown>),
      () => false,
    ),
  );
  assert.ok(Date.now() - started >= 25, 'the watchdog waited for its ceiling');
  const done = messages.filter((message) => message.type === 'side_done');
  assert.equal(done.length, 1);
  assert.equal(done[0]?.code, 'side_question_timeout');
  assert.equal(done[0]?.aborted, true);
  assert.equal(manager.isRunning('session-side-timeout'), false);
});

test('a settled side question releases the session once', async () => {
  mode = 'result';
  const manager = new SideQuestionManager(5_000);
  const messages: Array<Record<string, unknown>> = [];
  await manager.ask(
    { requestId: 'side-done', sessionId: 'session-side-done', cwd: process.cwd(), text: 'why?' },
    (message) => messages.push(message as unknown as Record<string, unknown>),
    () => false,
  );
  const done = messages.filter((message) => message.type === 'side_done');
  assert.equal(done.length, 1);
  assert.equal(done[0]?.text, '答案');
  assert.equal(done[0]?.code, undefined);
  assert.equal(manager.isRunning('session-side-done'), false);
});
