import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runDetailFlight,
  type DetailFlight,
  type DetailFlightAttemptResult,
} from '../../web/src/state/detail-flight.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flush(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

interface Key {
  id: string;
  cursor: string | null;
}

test('no join runs exactly one attempt and returns its value', async () => {
  const attempts: Array<{ key: Key; seq: number }> = [];
  const flight = runDetailFlight<string, Key>({
    initialKey: { id: 's', cursor: null },
    canRerun: () => true,
    attempt: async (key, self) => {
      self.markStarted(1);
      attempts.push({ key, seq: self.seq });
      return { value: 'first', rerunAllowed: true };
    },
  });
  assert.equal(await flight.promise, 'first');
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0], { key: { id: 's', cursor: null }, seq: 1 });
});

test('joins after the request started add one round each, including consecutive waves', async () => {
  const pending = [
    deferred<DetailFlightAttemptResult<string>>(),
    deferred<DetailFlightAttemptResult<string>>(),
    deferred<DetailFlightAttemptResult<string>>(),
    deferred<DetailFlightAttemptResult<string>>(),
  ];
  let calls = 0;
  let flight!: DetailFlight<string, Key>;
  flight = runDetailFlight<string, Key>({
    initialKey: { id: 's', cursor: 'c0' },
    canRerun: () => true,
    attempt: async (_key, self) => {
      self.markStarted(++calls);
      return pending[calls - 1]!.promise;
    },
  });
  // The first attempt is on the wire now: two callers join it, both share the
  // same promise and only one catch-up round runs.
  const joinedA = flight.join();
  const joinedB = flight.join();
  assert.equal(joinedA, flight.promise);
  assert.equal(joinedB, flight.promise);
  pending[0]!.resolve({ value: 'v1', rerunAllowed: true });
  await flush();
  assert.equal(calls, 2);
  // A second wave joins while the catch-up is in flight: one more round.
  const joinedC = flight.join();
  assert.equal(joinedC, flight.promise);
  pending[1]!.resolve({ value: 'v2', rerunAllowed: true });
  await flush();
  assert.equal(calls, 3);
  pending[2]!.resolve({ value: 'v3', rerunAllowed: true });
  assert.equal(await flight.promise, 'v3');
  assert.equal(calls, 3);
  assert.equal(await joinedA, 'v3');
});

test('a join before the attempt starts does not request a catch-up round', async () => {
  const gate = deferred<void>();
  let calls = 0;
  let flight!: DetailFlight<number, Key>;
  const pending = [deferred<DetailFlightAttemptResult<number>>(), deferred<DetailFlightAttemptResult<number>>()];
  flight = runDetailFlight<number, Key>({
    initialKey: { id: 's', cursor: null },
    canRerun: () => true,
    attempt: async (_key, self) => {
      await gate.promise;
      self.markStarted(++calls);
      return pending[calls - 1]!.promise;
    },
  });
  // Before markStarted there is no request on the wire: no invalidation.
  flight.join();
  const joined = flight.join();
  gate.resolve();
  await flush();
  assert.equal(calls, 1);
  pending[0]!.resolve({ value: 1, rerunAllowed: true });
  assert.equal(await joined, 1);
  assert.equal(calls, 1);
});

test('a catch-up round is skipped when the attempt disallows rerun (reset, branch switch, 404)', async () => {
  let calls = 0;
  let flight!: DetailFlight<string | null, Key>;
  const pending = [
    deferred<DetailFlightAttemptResult<string | null>>(),
    deferred<DetailFlightAttemptResult<string | null>>(),
  ];
  flight = runDetailFlight<string | null, Key>({
    initialKey: { id: 's', cursor: 'c0' },
    canRerun: () => true,
    attempt: async (_key, self) => {
      self.markStarted(++calls);
      return pending[calls - 1]!.promise;
    },
  });
  flight.join();
  pending[0]!.resolve({ value: null, rerunAllowed: false });
  assert.equal(await flight.promise, null);
  assert.equal(calls, 1);
});

test('canRerun false stops the loop even after a real join', async () => {
  let calls = 0;
  let canRerun = true;
  let flight!: DetailFlight<string, Key>;
  const pending = [deferred<DetailFlightAttemptResult<string>>(), deferred<DetailFlightAttemptResult<string>>()];
  flight = runDetailFlight<string, Key>({
    initialKey: { id: 's', cursor: 'c0' },
    canRerun: () => canRerun,
    attempt: async (_key, self) => {
      self.markStarted(++calls);
      return pending[calls - 1]!.promise;
    },
  });
  flight.join();
  canRerun = false;
  pending[0]!.resolve({ value: 'stale', rerunAllowed: true });
  assert.equal(await flight.promise, 'stale');
  assert.equal(calls, 1);
});

test('the attempt can advance the join key for the next round', async () => {
  const seen: Array<string | null> = [];
  let flight!: DetailFlight<string, Key>;
  const pending = [deferred<DetailFlightAttemptResult<string>>(), deferred<DetailFlightAttemptResult<string>>()];
  let calls = 0;
  flight = runDetailFlight<string, Key>({
    initialKey: { id: 's', cursor: 'c0' },
    canRerun: () => true,
    attempt: async (key, self) => {
      seen.push(key.cursor);
      self.markStarted(++calls);
      const result = await pending[calls - 1]!.promise;
      if (calls === 1) self.updateKey({ id: 's', cursor: 'c1' });
      return result;
    },
  });
  flight.join();
  pending[0]!.resolve({ value: 'v1', rerunAllowed: true });
  await flush();
  assert.equal(flight.key.cursor, 'c1');
  pending[1]!.resolve({ value: 'v2', rerunAllowed: true });
  assert.equal(await flight.promise, 'v2');
  assert.deepEqual(seen, ['c0', 'c1']);
});

test('release runs inside the loop before the promise settles, so a caller stays unjoinable', async () => {
  const order: string[] = [];
  let attempts = 0;
  let flight!: DetailFlight<string, Key>;
  const holder: { current: DetailFlight<string, Key> | null } = { current: null };
  const start = () => {
    if (holder.current) {
      order.push('join');
      return holder.current.join();
    }
    order.push('new');
    flight = runDetailFlight<string, Key>({
      initialKey: { id: 's', cursor: null },
      canRerun: () => true,
      attempt: async (_key, self) => {
        attempts += 1;
        self.markStarted(attempts);
        return { value: `run-${attempts}`, rerunAllowed: true };
      },
      release: () => {
        order.push('release');
        if (holder.current === flight) holder.current = null;
      },
    });
    holder.current = flight;
    return flight.promise;
  };
  const first = start();
  void first.then(() => order.push('settled'));
  assert.equal(await first, 'run-1');
  // By the time await returns, release already cleared the registration.
  assert.equal(holder.current, null);
  assert.deepEqual(order, ['new', 'release', 'settled']);
  assert.equal(await start(), 'run-2');
  assert.deepEqual(order, ['new', 'release', 'settled', 'new', 'release']);
  assert.equal(attempts, 2);
});

test('multiple joiners share the same final result and request count stays bounded', async () => {
  let calls = 0;
  const pending = [deferred<DetailFlightAttemptResult<number>>(), deferred<DetailFlightAttemptResult<number>>()];
  let flight!: DetailFlight<number, Key>;
  flight = runDetailFlight<number, Key>({
    initialKey: { id: 's', cursor: null },
    canRerun: () => true,
    attempt: async (_key, self) => {
      self.markStarted(++calls);
      return pending[calls - 1]!.promise;
    },
  });
  const waiters = [flight.promise, flight.join(), flight.join()];
  pending[0]!.resolve({ value: 10, rerunAllowed: true });
  await flush();
  assert.equal(calls, 2);
  pending[1]!.resolve({ value: 20, rerunAllowed: true });
  assert.deepEqual(await Promise.all(waiters), [20, 20, 20]);
  assert.equal(calls, 2);
});
