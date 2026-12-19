import assert from 'node:assert/strict';
import test from 'node:test';
import { collectStableRenderSample, sameRenderState } from '../../scripts/perf-sampling.mjs';

function status(generation: number, published = { context: 0, sessions: 0, detail: 0 }) {
  return { generation, published };
}

test('sameRenderState compares generation and every published counter', () => {
  const base = status(7, { context: 1, sessions: 2, detail: 3 });
  assert.equal(sameRenderState(base, status(7, { context: 1, sessions: 2, detail: 3 })), true);
  assert.equal(sameRenderState(base, status(8, { context: 1, sessions: 2, detail: 3 })), false);
  assert.equal(sameRenderState(base, status(7, { context: 2, sessions: 2, detail: 3 })), false);
  assert.equal(sameRenderState(base, status(7, { context: 1, sessions: 3, detail: 3 })), false);
  assert.equal(sameRenderState(base, status(7, { context: 1, sessions: 2, detail: 4 })), false);
  assert.equal(sameRenderState(base, null), false);
  assert.equal(sameRenderState(null, base), false);
  assert.equal(sameRenderState(base, { generation: 7 } as never), false);
  assert.equal(sameRenderState(base, { generation: 7, published: {} } as never), false);
  assert.equal(sameRenderState({ generation: Number.NaN, published: base.published }, base), false);
});

test('observer not ready returns null without forcing GC or reading samples', async () => {
  const events: string[] = [];
  const result = await collectStableRenderSample({
    observerReady: false,
    collectGarbage: () => {
      events.push('gc');
    },
    read: async () => {
      events.push('read');
      return { status: status(1), sample: { stale: 1 } };
    },
  });
  assert.equal(result, null);
  assert.deepEqual(events, []);
});

test('accepts a sample only after two consecutive post-GC states match', async () => {
  const events: string[] = [];
  const states = [status(4), status(4)];
  const samples = [{ id: 1 }, { id: 2 }];
  let reads = 0;
  const result = await collectStableRenderSample({
    collectGarbage: async () => {
      await Promise.resolve();
      events.push('gc');
    },
    read: async () => {
      events.push('read');
      const index = reads;
      reads += 1;
      return { status: states[index], sample: samples[index] };
    },
  });
  assert.deepEqual(result, { id: 2 });
  assert.equal(reads, 2);
  assert.deepEqual(events, ['gc', 'read', 'gc', 'read']);
});

test('a publish between rounds triggers a retry and returns the settled sample', async () => {
  const events: string[] = [];
  const states = [
    status(1, { context: 0, sessions: 0, detail: 0 }),
    status(2, { context: 1, sessions: 1, detail: 0 }),
    status(2, { context: 1, sessions: 1, detail: 0 }),
  ];
  const samples = [{ id: 'stale' }, { id: 'published' }, { id: 'settled' }];
  let reads = 0;
  const result = await collectStableRenderSample({
    collectGarbage: async () => {
      events.push('gc');
    },
    read: async () => {
      events.push('read');
      const index = reads;
      reads += 1;
      return { status: states[index], sample: samples[index] };
    },
  });
  assert.deepEqual(result, { id: 'settled' });
  assert.equal(reads, 3);
  assert.deepEqual(events, ['gc', 'read', 'gc', 'read', 'gc', 'read']);
});

test('a published counter change alone retries even when generation is unchanged', async () => {
  const states = [
    status(5, { context: 0, sessions: 0, detail: 0 }),
    status(5, { context: 0, sessions: 0, detail: 1 }),
    status(5, { context: 0, sessions: 0, detail: 1 }),
  ];
  const samples = [{ id: 1 }, { id: 2 }, { id: 3 }];
  let reads = 0;
  const result = await collectStableRenderSample({
    collectGarbage: () => undefined,
    read: async () => ({ status: states[reads], sample: samples[reads++] }),
  });
  assert.deepEqual(result, { id: 3 });
});

test('persistent changes fail closed after maxAttempts GC rounds', async () => {
  let gcCalls = 0;
  let reads = 0;
  await assert.rejects(
    () =>
      collectStableRenderSample({
        maxAttempts: 4,
        collectGarbage: () => {
          gcCalls += 1;
        },
        read: async () => ({
          status: status(reads),
          sample: { id: reads++ },
        }),
      }),
    /did not settle after 4 GC attempts/,
  );
  assert.equal(gcCalls, 4);
  assert.equal(reads, 4);
});

test('default maxAttempts is 5', async () => {
  let gcCalls = 0;
  await assert.rejects(
    () =>
      collectStableRenderSample({
        collectGarbage: () => {
          gcCalls += 1;
        },
        read: async () => ({ status: status(gcCalls), sample: {} }),
      }),
    /did not settle after 5 GC attempts/,
  );
  assert.equal(gcCalls, 5);
});

test('a publish arriving right after the last allowed attempt still fails closed', async () => {
  let gcCalls = 0;
  await assert.rejects(
    () =>
      collectStableRenderSample({
        maxAttempts: 2,
        collectGarbage: () => {
          gcCalls += 1;
        },
        read: async () => ({ status: status(gcCalls), sample: {} }),
      }),
    /did not settle after 2 GC attempts/,
  );
  assert.equal(gcCalls, 2);
});

test('malformed reads and GC errors propagate instead of returning a sample', async () => {
  await assert.rejects(
    () =>
      collectStableRenderSample({
        collectGarbage: () => undefined,
        read: async () => ({ status: status(1) }) as never,
      }),
    /must return \{ status, sample \}/,
  );
  await assert.rejects(
    () =>
      collectStableRenderSample({
        collectGarbage: () => {
          throw new Error('cdp gone');
        },
        read: async () => ({ status: status(1), sample: {} }),
      }),
    /cdp gone/,
  );
});
