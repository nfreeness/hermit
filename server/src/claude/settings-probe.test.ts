import assert from 'node:assert/strict';
import test from 'node:test';
import { narrowDown, probeChannel } from './settings-probe.js';

/**
 * These tests drive the probe's bookkeeping with a fake worker and a fake
 * `accepts`, so they do not touch the CLI's resolver or the real config dir.
 */

test('narrowDown reports an unlocalizable rejection as null, not as healthy', async () => {
  // Neither key is rejected on its own; the file is only dropped when both are
  // present. `[]` would tell the write path the file is fine and leave the tier
  // silently ignored.
  const accepts = async (candidate: Record<string, unknown>) => !('a' in candidate && 'b' in candidate);
  assert.equal(await narrowDown({ a: 1, b: 1 }, accepts), null);
});

test('narrowDown returns [] when a sentinel proves only ignored keys are present', async () => {
  // The tier is omitted from `sources` until a known-good key is added, so this
  // is "nothing wrong", not "could not diagnose".
  const accepts = async (candidate: Record<string, unknown>) => 'theme' in candidate;
  assert.deepEqual(await narrowDown({ deniedModels: ['claude-opus-5'] }, accepts), []);
});

type Sent = { type: string; id?: number; root?: string; value?: unknown };
type Reply = { type: string; id?: number; accepted?: boolean; error?: string };

class FakeWorker {
  readonly sent: Sent[] = [];
  terminated = false;
  private onMessage?: (message: Reply) => void;
  private onExit?: (code: number) => void;

  postMessage(message: unknown): void {
    this.sent.push(message as Sent);
  }
  on(event: 'message', listener: (message: Reply) => void): void {
    assert.equal(event, 'message');
    this.onMessage = listener;
  }
  once(event: 'error' | 'exit', listener: (value: never) => void): void {
    if (event === 'exit') this.onExit = listener as (code: number) => void;
  }
  terminate(): void {
    this.terminated = true;
  }

  emitReady(): void {
    this.onMessage?.({ type: 'ready' });
  }
  emitResult(id: number, result: { accepted?: boolean; error?: string }): void {
    this.onMessage?.({ type: 'result', id, ...result });
  }
  emitExit(code: number): void {
    this.onExit?.(code);
  }

  lastTestId(): number {
    return this.sent.at(-1)?.id ?? 0;
  }
}

test('a worker error rejects the probe in flight instead of waiting for its guard', async () => {
  const worker = new FakeWorker();
  const channel = probeChannel(worker, '/tmp/hermit-probe-test', 30_000);
  worker.emitReady();
  const { accepts } = await channel;

  const answer = accepts({ model: 'm' });
  worker.emitResult(worker.lastTestId(), { error: 'resolver exploded' });

  await assert.rejects(answer, /resolver exploded/);
});

test('a worker exit rejects every probe still in flight', async () => {
  const worker = new FakeWorker();
  const channel = probeChannel(worker, '/tmp/hermit-probe-test', 30_000);
  worker.emitReady();
  const { accepts } = await channel;

  const first = accepts({ a: 1 });
  const second = accepts({ b: 2 });
  worker.emitExit(1);

  await assert.rejects(first, /意外退出/);
  await assert.rejects(second, /意外退出/);
});
