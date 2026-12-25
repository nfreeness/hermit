import assert from 'node:assert/strict';
import test from 'node:test';
import type { CostCoverage, CostDayPoint, CostSummary } from '@hermit/protocol';
import {
  COSTS_SUMMARY_CACHE_LIMIT,
  CostsReader,
  POLL_INTERVAL_MS,
  SummaryCache,
  TICK_DEBOUNCE_MS,
  TICK_THROTTLE_MS,
  coverageStatus,
  isDisplayableSummary,
  isEmptySnapshot,
  isSettledSummary,
  type CostsQuery,
  type CostsReadEnv,
} from '../../web/src/components/costs/costsRead.ts';

/**
 * The read state machine is exercised with a fake clock, deferred answers and
 * a visibility flag; these tests pin the ordering rules the desktop and phone
 * pages share: query switches cancel old work, background checks coalesce,
 * pending skeletons stay skeletons, and failures stop automatic polling.
 */

const KEY_A = 'query-a';
const KEY_B = 'query-b';
const KEY_C = 'query-c';

function coverage(overrides: Partial<CostCoverage> = {}): CostCoverage {
  return {
    filesComplete: true,
    pricingStale: false,
    indexing: false,
    pendingFiles: 0,
    pendingSessions: 0,
    oldestPendingMtime: null,
    rollupSeq: 0,
    summaryPending: false,
    summaryError: false,
    ledgerVersion: 1,
    ...overrides,
  };
}

function dayPoint(day = '2026-12-26'): CostDayPoint {
  return {
    day,
    costUsd: 1,
    messageCount: 1,
    sessionCount: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    hourlyCostUsd: Array.from({ length: 24 }, () => 0),
  };
}

type SummaryOverrides = Omit<Partial<CostSummary>, 'coverage'> & { coverage?: Partial<CostCoverage> };

function makeSummary(overrides: SummaryOverrides = {}): CostSummary {
  const { coverage: cov, ...rest } = overrides;
  return {
    generatedAt: '2026-12-26T10:00:00.000Z',
    timeZone: 'UTC',
    period: {
      kind: 'all',
      startDay: '2026-10-01',
      endDay: '2026-12-26',
      startAt: '2026-10-01T00:00:00.000Z',
      endAt: '2026-12-27T00:00:00.000Z',
    },
    serverTime: '2026-12-26T10:00:00.000Z',
    totalCostUsd: 12.5,
    totalSessions: 1,
    totalMessages: 2,
    userMessages: 1,
    assistantMessages: 1,
    toolCalls: 1,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    averageCostPerSession: 12.5,
    days: [dayPoint()],
    projects: [],
    models: [],
    sources: [],
    availableSources: ['claude-code'],
    sourceInfo: [],
    sessions: [],
    tools: [],
    windows: [],
    unpricedModels: [],
    hasUnknownCost: false,
    indexedFiles: 1,
    ...rest,
    coverage: coverage(cov),
  };
}

function emptySummary(overrides: SummaryOverrides = {}): CostSummary {
  // The server materializes one zero-filled point per day of the period; a
  // single-day cold skeleton carries its empty day bucket rather than `[]`.
  const zeroDay: CostDayPoint = {
    ...dayPoint(),
    costUsd: 0,
    messageCount: 0,
    sessionCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  return makeSummary({
    totalCostUsd: 0,
    totalSessions: 0,
    totalMessages: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    averageCostPerSession: 0,
    days: [zeroDay],
    projects: [],
    models: [],
    sessions: [],
    indexedFiles: 0,
    ...overrides,
    coverage: { summaryPending: true, summaryError: false, indexing: true, ...overrides.coverage },
  });
}

function query(overrides: Partial<CostsQuery> = {}): CostsQuery {
  return {
    period: 'all',
    queryStart: '',
    queryEnd: '',
    projectPath: '',
    zone: 'local',
    sessionSort: 'lastAt',
    sessionOrder: 'desc',
    source: '',
    ...overrides,
  };
}

interface Task {
  at: number;
  fn: () => void;
}

class FakeClock {
  now = 0;
  private seq = 0;
  private tasks = new Map<number, Task>();

  set = (fn: () => void, ms: number): number => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + Math.max(0, ms), fn });
    return id;
  };

  clear = (handle: unknown): void => {
    this.tasks.delete(handle as number);
  };

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextTask: Task | null = null;
      for (const [id, task] of this.tasks) {
        if (task.at > target) continue;
        if (nextTask === null || task.at < nextTask.at || (task.at === nextTask.at && id < nextId!)) {
          nextId = id;
          nextTask = task;
        }
      }
      if (nextTask === null || nextId === null) break;
      this.tasks.delete(nextId);
      this.now = nextTask.at;
      nextTask.fn();
    }
    this.now = target;
  }

  get pending(): number {
    return this.tasks.size;
  }
}

interface FakeRequest {
  query: CostsQuery;
  force: boolean;
  signal: AbortSignal;
  resolve(value: CostSummary): void;
  reject(cause: unknown): void;
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

async function flush(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function setup(
  options: {
    key?: string;
    query?: Partial<CostsQuery>;
    cache?: SummaryCache;
    active?: boolean;
    visible?: boolean;
    today?: string;
  } = {},
) {
  const clock = new FakeClock();
  const requests: FakeRequest[] = [];
  let visible = options.visible ?? true;
  let today = options.today ?? '2026-12-26';
  let visibilityListeners: Array<() => void> = [];
  let sourceInvalidCalls = 0;
  const cache = options.cache ?? new SummaryCache();
  const env: CostsReadEnv = {
    fetchSummary: (q, { force, signal }) =>
      new Promise<CostSummary>((resolve, reject) => {
        requests.push({ query: q, force, signal, resolve, reject });
      }),
    now: () => clock.now,
    setTimer: clock.set,
    clearTimer: clock.clear,
    isVisible: () => visible,
    onVisibilityChange: (listener) => {
      visibilityListeners.push(listener);
      return () => {
        visibilityListeners = visibilityListeners.filter((item) => item !== listener);
      };
    },
    todayKey: () => today,
    describeError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    summaryErrorText: () => '费用摘要暂时不可用，请稍后重试',
    isSourceInvalid: (cause) => Boolean((cause as { sourceInvalid?: boolean } | null)?.sourceInvalid),
    retryAfterMs: (cause) => (cause as { retryAfterMs?: number } | null)?.retryAfterMs ?? 0,
    onSourceInvalid: () => {
      sourceInvalidCalls += 1;
    },
  };
  const key = options.key ?? KEY_A;
  const reader = new CostsReader({ key, query: query(options.query), env, cache });
  if (options.active ?? true) reader.setActive(true);
  const advance = async (ms: number) => {
    clock.advance(ms);
    await flush();
  };
  const setVisible = async (next: boolean) => {
    visible = next;
    for (const listener of [...visibilityListeners]) listener();
    await flush();
  };
  return {
    clock,
    requests,
    reader,
    cache,
    advance,
    setVisible,
    setToday: (value: string) => {
      today = value;
    },
    get sourceInvalidCalls() {
      return sourceInvalidCalls;
    },
    get listenerCount() {
      return visibilityListeners.length;
    },
  };
}

test('cold start waits in the skeleton, paints a settled answer and reuses the cache on reopen', async () => {
  const cache = new SummaryCache();
  const first = setup({ cache });
  assert.equal(first.requests.length, 1);
  assert.equal(first.reader.getState().loading, true);
  assert.equal(first.reader.getState().summary, null);
  const answer = makeSummary({ totalCostUsd: 42, generatedAt: '2026-12-26T10:00:00.000Z' });
  first.requests[0]!.resolve(answer);
  await flush();
  assert.equal(first.reader.getState().summary, answer);
  assert.equal(first.reader.getState().loading, false);
  assert.equal(first.reader.getState().refreshing, false);
  assert.equal(cache.read(KEY_A, '2026-12-26'), answer);

  first.reader.setQuery(KEY_B, query({ period: 'today' }));
  assert.equal(first.reader.getState().summary, null, 'a miss clears the previous query numbers');
  assert.equal(first.reader.getState().loading, true);
  assert.equal(first.requests.length, 2);
  first.requests[1]!.resolve(makeSummary({ totalCostUsd: 1, generatedAt: '2026-12-26T10:01:00.000Z' }));
  await flush();

  first.reader.setQuery(KEY_A, query());
  // A cache hit paints at once and revalidates in the background.
  assert.equal(first.reader.getState().summary, answer);
  assert.equal(first.reader.getState().loading, false);
  assert.equal(first.reader.getState().refreshing, true);
  assert.equal(first.requests.length, 3);
  assert.equal(first.requests[2]!.force, false);
  first.reader.dispose();
});

test('switching query aborts the old request and drops its late answer or error', async () => {
  const { reader, requests } = setup();
  assert.equal(requests.length, 1);
  reader.setQuery(KEY_B, query({ period: 'yesterday' }));
  assert.equal(requests[0]!.signal.aborted, true);
  assert.equal(requests.length, 2);
  assert.equal(reader.getState().key, KEY_B);

  // A response from the aborted query arriving late must not touch state.
  requests[0]!.resolve(makeSummary({ totalCostUsd: 999 }));
  await flush();
  assert.equal(reader.getState().summary, null);
  assert.equal(reader.getState().loading, true);

  reader.setQuery(KEY_C, query({ period: 'week' }));
  assert.equal(requests[1]!.signal.aborted, true);
  requests[1]!.reject(abortError());
  await flush();
  assert.equal(reader.getState().error, null);
  assert.equal(reader.getState().stale, false);
  assert.equal(reader.getState().loading, true);
  assert.equal(requests.length, 3);

  const week = makeSummary({ totalCostUsd: 7 });
  requests[2]!.resolve(week);
  await flush();
  assert.equal(reader.getState().summary, week);
  assert.equal(reader.getState().key, KEY_C);
  reader.dispose();
});

test('a cold skeleton is not displayed or cached; a settled empty answer is', async () => {
  const cache = new SummaryCache();
  const { reader, requests, advance } = setup({ cache });
  const skeleton = emptySummary({ coverage: { summaryPending: true, indexing: true, filesComplete: false } });
  assert.equal(skeleton.days.length, 1, 'the real skeleton keeps the period day bucket');
  assert.equal(isEmptySnapshot(skeleton), true);
  assert.equal(isDisplayableSummary(skeleton), false);
  assert.equal(isSettledSummary(skeleton), false);

  requests[0]!.resolve(skeleton);
  await flush();
  let state = reader.getState();
  assert.equal(state.summary, null, 'a cold skeleton must keep showing the skeleton, not $0.00 cards');
  assert.equal(state.loading, true);
  assert.equal(state.stale, false);
  assert.equal(state.error, null);
  assert.equal(state.coverage?.summaryPending, true);
  assert.equal(cache.read(KEY_A, '2026-12-26'), null, 'a skeleton never enters the settled cache');

  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2, 'the pending skeleton keeps polling');
  const settledEmpty = emptySummary({ coverage: { summaryPending: false, indexing: false, filesComplete: true } });
  assert.equal(isDisplayableSummary(settledEmpty), true);
  requests[1]!.resolve(settledEmpty);
  await flush();
  state = reader.getState();
  assert.equal(state.summary, settledEmpty, 'a genuinely empty settled period is a real answer');
  assert.equal(state.loading, false);
  assert.equal(cache.read(KEY_A, '2026-12-26'), settledEmpty);
  await advance(10_000);
  assert.equal(requests.length, 2, 'polling stops once the summary is settled');
  reader.dispose();
});

test('a cold skeleton with zero-filled day buckets is still empty, while a day with activity is not', () => {
  const skeleton = emptySummary({ coverage: { summaryPending: true, indexing: true } });
  assert.equal(isEmptySnapshot(skeleton), true);
  const withDay = emptySummary();
  withDay.days[0]!.costUsd = 0.01;
  assert.equal(isEmptySnapshot(withDay), false);
  const withProject = emptySummary({ projects: [{ projectPath: '/repo' } as never] });
  assert.equal(isEmptySnapshot(withProject), false);
});

test('an old pending snapshot is shown but not cached, then replaced and cached when settled', async () => {
  const cache = new SummaryCache();
  const { reader, requests, advance } = setup({ cache });
  const old = makeSummary({
    totalCostUsd: 20,
    generatedAt: '2026-12-26T09:00:00.000Z',
    coverage: { summaryPending: true, indexing: true },
  });
  assert.equal(isDisplayableSummary(old), true);
  requests[0]!.resolve(old);
  await flush();
  assert.equal(reader.getState().summary, old);
  assert.equal(reader.getState().loading, false);
  assert.equal(reader.getState().stale, false);
  assert.equal(cache.read(KEY_A, '2026-12-26'), null);

  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2);
  const fresh = makeSummary({ totalCostUsd: 21, generatedAt: '2026-12-26T09:05:00.000Z' });
  requests[1]!.resolve(fresh);
  await flush();
  assert.equal(reader.getState().summary, fresh);
  assert.equal(cache.read(KEY_A, '2026-12-26'), fresh);
  reader.dispose();
});

test('a pending snapshot older than the displayed cache keeps the newer numbers', async () => {
  const cache = new SummaryCache();
  const cached = makeSummary({ totalCostUsd: 99, generatedAt: '2026-12-26T10:00:00.000Z' });
  cache.write(KEY_A, cached, '2026-12-26');
  const { reader, requests, advance } = setup({ cache });
  assert.equal(reader.getState().summary, cached);
  assert.equal(requests.length, 1, 'a cache hit still revalidates');
  const older = makeSummary({
    totalCostUsd: 10,
    generatedAt: '2026-12-26T09:00:00.000Z',
    coverage: { summaryPending: true, indexing: true },
  });
  requests[0]!.resolve(older);
  await flush();
  assert.equal(reader.getState().summary?.totalCostUsd, 99);
  assert.equal(reader.getState().coverage?.summaryPending, true, 'coverage follows the server so polling resumes');
  assert.equal(reader.getState().loading, false);
  assert.equal(reader.getState().stale, false);

  await advance(POLL_INTERVAL_MS);
  const settled = makeSummary({ totalCostUsd: 120, generatedAt: '2026-12-26T11:00:00.000Z' });
  requests[1]!.resolve(settled);
  await flush();
  assert.equal(reader.getState().summary?.totalCostUsd, 120);
  reader.dispose();
});

test('a cold skeleton after a server restart keeps the cached numbers while polling', async () => {
  const cache = new SummaryCache();
  const cached = makeSummary({ totalCostUsd: 50, generatedAt: '2026-12-26T10:00:00.000Z' });
  cache.write(KEY_A, cached, '2026-12-26');
  const { reader, requests, advance } = setup({ cache });
  requests[0]!.resolve(emptySummary({ coverage: { summaryPending: true, indexing: true } }));
  await flush();
  assert.equal(reader.getState().summary?.totalCostUsd, 50);
  assert.equal(reader.getState().coverage?.summaryPending, true);
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2);
  const fresh = makeSummary({ totalCostUsd: 60, generatedAt: '2026-12-26T11:00:00.000Z' });
  requests[1]!.resolve(fresh);
  await flush();
  assert.equal(reader.getState().summary?.totalCostUsd, 60);
  reader.dispose();
});

test('only settled answers are cached; failures are not; cache expires across days and evicts LRU', async () => {
  const cache = new SummaryCache();
  const failed = setup({ cache });
  failed.requests[0]!.reject(new Error('boom'));
  await flush();
  assert.equal(failed.reader.getState().error, 'boom');
  assert.equal(cache.read(KEY_A, '2026-12-26'), null);
  failed.reader.dispose();

  const dayA = makeSummary({ totalCostUsd: 5, generatedAt: '2026-12-26T10:00:00.000Z' });
  const dayCache = new SummaryCache();
  const dayReader = setup({ cache: dayCache, today: '2026-12-26' });
  dayReader.requests[0]!.resolve(dayA);
  await flush();
  dayReader.setToday('2026-12-27');
  dayReader.reader.setQuery(KEY_B, query({ period: 'today' }));
  dayReader.requests[1]!.resolve(makeSummary({ totalCostUsd: 2, generatedAt: '2026-12-27T00:01:00.000Z' }));
  await flush();
  dayReader.reader.setQuery(KEY_A, query());
  assert.equal(dayReader.reader.getState().summary, null, 'yesterday cache must not pose as today');
  assert.equal(dayReader.reader.getState().loading, true);
  assert.equal(dayReader.requests.length, 3);
  dayReader.reader.dispose();

  const lru = new SummaryCache(2);
  const a = makeSummary({ totalCostUsd: 1 });
  const b = makeSummary({ totalCostUsd: 2 });
  const c = makeSummary({ totalCostUsd: 3 });
  lru.write('a', a, '2026-12-26');
  lru.write('b', b, '2026-12-26');
  lru.read('a', '2026-12-26');
  lru.write('c', c, '2026-12-26');
  assert.equal(lru.read('b', '2026-12-26'), null);
  assert.equal(lru.read('a', '2026-12-26'), a);
  assert.equal(lru.read('c', '2026-12-26'), c);
  assert.equal(COSTS_SUMMARY_CACHE_LIMIT, 8);
});

test('force refresh preempts an in-flight background check without reporting its abort', async () => {
  const cache = new SummaryCache();
  const first = setup({ cache });
  const initial = makeSummary({ totalCostUsd: 1, generatedAt: '2026-12-26T10:00:00.000Z' });
  first.requests[0]!.resolve(initial);
  await flush();
  first.reader.notifyRevision();
  await first.advance(TICK_DEBOUNCE_MS);
  assert.equal(first.requests.length, 2);
  const background = first.requests[1]!;
  assert.equal(background.force, false);

  const forced = first.reader.refresh();
  assert.equal(background.signal.aborted, true, 'force aborts the background request');
  assert.equal(first.requests.length, 3);
  const forceRequest = first.requests[2]!;
  assert.equal(forceRequest.force, true);

  background.reject(abortError());
  await flush();
  let state = first.reader.getState();
  assert.equal(state.error, null, 'the aborted request must not surface an error');
  assert.equal(state.stale, false, 'the aborted request must not surface a stale notice');
  assert.equal(state.refreshing, true, 'the force request is still in flight');
  assert.equal(state.summary, initial);

  const refreshed = makeSummary({ totalCostUsd: 2, generatedAt: '2026-12-26T10:05:00.000Z' });
  forceRequest.resolve(refreshed);
  await forced;
  state = first.reader.getState();
  assert.equal(state.summary, refreshed);
  assert.equal(state.refreshing, false);
  assert.equal(state.error, null);
  first.reader.dispose();
});

test('a superseded response arriving after force started is ignored entirely', async () => {
  const cache = new SummaryCache();
  const { reader, requests, advance } = setup({ cache });
  const initial = makeSummary({ totalCostUsd: 1, generatedAt: '2026-12-26T10:00:00.000Z' });
  requests[0]!.resolve(initial);
  await flush();
  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  const background = requests[1]!;
  const forced = reader.refresh();
  const forceRequest = requests[2]!;
  // The aborted background promise still resolves (some transports do), after
  // the force request was sent: it must not apply over the pending force.
  background.resolve(
    makeSummary({
      totalCostUsd: 100,
      generatedAt: '2026-12-26T09:00:00.000Z',
      coverage: { summaryPending: true, indexing: true },
    }),
  );
  await flush();
  assert.equal(reader.getState().summary?.totalCostUsd, 1);
  assert.equal(reader.getState().refreshing, true);
  const refreshed = makeSummary({ totalCostUsd: 3, generatedAt: '2026-12-26T10:10:00.000Z' });
  forceRequest.resolve(refreshed);
  await forced;
  assert.equal(reader.getState().summary?.totalCostUsd, 3);
  reader.dispose();
});

test('force failure with data keeps the numbers and shows the stale notice instead of an error block', async () => {
  const cache = new SummaryCache();
  const { reader, requests } = setup({ cache });
  const initial = makeSummary({ totalCostUsd: 1 });
  requests[0]!.resolve(initial);
  await flush();
  const forced = reader.refresh();
  requests[1]!.reject(new Error('network down'));
  await forced;
  const state = reader.getState();
  assert.equal(state.summary, initial);
  assert.equal(state.error, null);
  assert.equal(state.stale, true);
  assert.equal(state.refreshing, false);
  reader.dispose();
});

test('revision bursts debounce, throttle ticks to 5s, keep the in-flight answer and run one trailing check', async () => {
  const cache = new SummaryCache();

  // In-flight answer + trailing: a revision fires while the first request is
  // still on the wire; its answer still applies and one follow-up runs.
  const trailing = setup({ cache });
  trailing.reader.notifyRevision();
  trailing.reader.notifyRevision();
  await trailing.advance(TICK_DEBOUNCE_MS);
  assert.equal(trailing.requests.length, 1, 'the tick waits for the in-flight answer instead of racing it');
  const firstAnswer = makeSummary({ totalCostUsd: 5, generatedAt: '2026-12-26T10:00:00.000Z' });
  trailing.requests[0]!.resolve(firstAnswer);
  await flush();
  assert.equal(trailing.reader.getState().summary, firstAnswer);
  assert.equal(trailing.requests.length, 2, 'one trailing check runs after settle');
  trailing.requests[1]!.resolve(makeSummary({ totalCostUsd: 6, generatedAt: '2026-12-26T10:00:10.000Z' }));
  await flush();
  trailing.reader.dispose();

  // Burst debounce + 5s minimum interval between ticks.
  const timed = setup({ cache: new SummaryCache() });
  timed.requests[0]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z' }));
  await flush();
  const count = () => timed.requests.length;

  timed.reader.notifyRevision(); // t=0
  await flush();
  timed.clock.advance(1_000);
  timed.reader.notifyRevision(); // restarts the 1.5s debounce
  await timed.advance(1_499);
  assert.equal(count(), 1, 'burst still debouncing');
  await timed.advance(1);
  assert.equal(count(), 2, 'one tick after 1.5s of quiet');
  const lastTickAt = timed.clock.now;
  timed.requests[1]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:01:00.000Z' }));
  await flush();

  timed.reader.notifyRevision();
  await timed.advance(TICK_DEBOUNCE_MS);
  assert.equal(count(), 2, 'debounce done but inside the 5s throttle window');
  await timed.advance(TICK_THROTTLE_MS - TICK_DEBOUNCE_MS - 1);
  assert.equal(count(), 2);
  await timed.advance(1);
  assert.equal(count(), 3, 'the throttled tick runs when 5s since the previous tick elapsed');
  assert.equal(timed.clock.now - lastTickAt, TICK_THROTTLE_MS);
  timed.reader.dispose();
});

test('polling keeps its 1.5s cadence, is not throttled by ticks, and force is immediate', async () => {
  const { reader, requests, advance } = setup({ cache: new SummaryCache() });
  const busy = makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z', coverage: { indexing: true } });
  const settled = makeSummary({ generatedAt: '2026-12-26T10:02:00.000Z' });
  requests[0]!.resolve(makeSummary({ generatedAt: '2026-12-26T09:59:00.000Z' }));
  await flush();

  // A tick sets the 5s throttle at t=1.5s and answers with a busy coverage.
  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  assert.equal(requests.length, 2, 'the tick comes after the debounce');
  requests[1]!.resolve(busy);
  await flush();
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 3, 'polling is not throttled by the 5s tick window');
  assert.equal(requests[2]!.force, false);
  requests[2]!.resolve(busy);
  await flush();
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 4, 'polls keep coming every 1.5s while indexing');
  requests[3]!.resolve(settled);
  await flush();
  await advance(10_000);
  assert.equal(requests.length, 4, 'polling stops once settled');

  const forced = reader.refresh();
  assert.equal(requests.length, 5, 'force sends immediately');
  assert.equal(requests[4]!.force, true);
  requests[4]!.resolve(settled);
  await forced;
  assert.equal(reader.getState().summary, settled);
  reader.dispose();
});

test('polling during an in-flight tick is remembered as one trailing poll', async () => {
  const { reader, requests, advance } = setup({ cache: new SummaryCache() });
  const busy = makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z', coverage: { indexing: true } });
  requests[0]!.resolve(busy);
  await flush();
  // A tick goes on the wire before the poll timer fires.
  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  assert.equal(requests.length, 2);
  const inFlight = requests[1]!;
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2, 'the poll joins while the tick is in flight');
  inFlight.resolve(busy);
  await flush();
  assert.equal(requests.length, 3, 'the trailing poll runs as soon as the answer lands');
  assert.equal(requests[2]!.force, false);
  reader.dispose();
});

test('inactive and hidden pages only mark dirty, clear timers, and catch up once on return', async () => {
  const { reader, requests, advance, setVisible } = setup({ cache: new SummaryCache() });
  const busy = makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z', coverage: { indexing: true } });
  requests[0]!.resolve(busy);
  await flush();

  // Leaving the tab clears the poll timer and records revisions without fetching.
  reader.setActive(false);
  reader.notifyRevision();
  await advance(10_000);
  assert.equal(requests.length, 1, 'no background request while inactive');
  reader.setActive(true);
  await flush();
  assert.equal(requests.length, 2, 'returning to the page catches up once');
  requests[1]!.resolve(busy);
  await flush();

  // Hidden document: a debounced revision and the poll timer are cleared.
  reader.notifyRevision();
  await advance(1_000);
  await setVisible(false);
  await advance(10_000);
  assert.equal(requests.length, 2, 'hiding clears the pending debounce timer');
  await setVisible(true);
  await flush();
  assert.equal(requests.length, 3, 'becoming visible catches up once');
  requests[2]!.resolve(busy);
  await flush();

  // With no dirty tick, becoming visible resumes the busy poll immediately,
  // even inside the 5s tick throttle window.
  await setVisible(false);
  await advance(10_000);
  assert.equal(requests.length, 3);
  await setVisible(true);
  await flush();
  assert.equal(requests.length, 4, 'busy polling resumes immediately on visibility');
  requests[3]!.resolve(busy);
  await flush();
  reader.dispose();
});

test('failure after data stops automatic polling until retry or a later revision', async () => {
  const { reader, requests, advance } = setup({ cache: new SummaryCache() });
  const busy = makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z', coverage: { indexing: true } });
  requests[0]!.resolve(busy);
  await flush();
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2);
  requests[1]!.reject(new Error('network down'));
  await flush();
  let state = reader.getState();
  assert.equal(state.summary, busy, 'old data stays visible');
  assert.equal(state.stale, true);
  assert.equal(state.error, null);

  await advance(10_000);
  assert.equal(requests.length, 2, 'a failed background check must not keep polling on stale coverage');

  const forced = reader.refresh();
  assert.equal(requests.length, 3);
  requests[2]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:05:00.000Z' }));
  await forced;
  state = reader.getState();
  assert.equal(state.stale, false);
  assert.equal(state.error, null);

  // A later revision also restarts the failed check (not an automatic poll).
  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  assert.equal(requests.length, 4);
  requests[3]!.reject(new Error('network down'));
  await flush();
  assert.equal(reader.getState().stale, true);
  await advance(10_000);
  assert.equal(requests.length, 4);
  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  assert.equal(requests.length, 5);
  requests[4]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:20:00.000Z' }));
  await flush();
  state = reader.getState();
  assert.equal(state.stale, false);
  assert.equal(state.error, null);
  reader.dispose();
});

test('summaryError keeps the last snapshot with a stale notice and stops polling', async () => {
  const { reader, requests, advance } = setup({ cache: new SummaryCache() });
  const initial = makeSummary({ totalCostUsd: 30, generatedAt: '2026-12-26T10:00:00.000Z' });
  requests[0]!.resolve(initial);
  await flush();

  reader.notifyRevision();
  await advance(TICK_DEBOUNCE_MS);
  assert.equal(requests.length, 2);
  const errored = makeSummary({
    totalCostUsd: 30,
    generatedAt: '2026-12-26T09:30:00.000Z',
    coverage: { summaryError: true, indexing: true },
  });
  requests[1]!.resolve(errored);
  await flush();
  const state = reader.getState();
  assert.equal(state.summary?.totalCostUsd, 30);
  assert.equal(state.stale, true);
  assert.equal(state.error, null);
  await advance(10_000);
  assert.equal(requests.length, 2, 'summaryError does not auto-poll');

  const forced = reader.refresh();
  assert.equal(requests.length, 3);
  requests[2]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:10:00.000Z' }));
  await forced;
  assert.equal(reader.getState().stale, false);
  reader.dispose();
});

test('a failure without data shows the error block, honours Retry-After, and retry recovers', async () => {
  const { reader, requests, advance } = setup({ cache: new SummaryCache() });
  const failure = Object.assign(new Error('费用摘要暂时不可用，请稍后重试'), { retryAfterMs: 2_000 });
  requests[0]!.reject(failure);
  await flush();
  let state = reader.getState();
  assert.equal(state.error, '费用摘要暂时不可用，请稍后重试');
  assert.equal(state.loading, false);
  assert.equal(state.stale, false);
  assert.equal(state.retryAfterMs, 2_000);
  assert.equal(requests.length, 1, 'no automatic retry timer issues a request');

  reader.notifyRevision();
  await advance(1_999);
  assert.equal(reader.getState().retryAfterMs, 2_000);
  assert.equal(requests.length, 1, 'a revision does not bypass Retry-After');
  await advance(1);
  assert.equal(reader.getState().retryAfterMs, 0);
  assert.equal(requests.length, 1, 'cooldown expiry does not auto-retry');

  const retry = reader.refresh();
  state = reader.getState();
  assert.equal(state.error, null, 'retry clears the error block while loading');
  assert.equal(state.loading, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.force, true);
  requests[1]!.resolve(makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z' }));
  await retry;
  assert.ok((reader.getState().summary?.totalCostUsd ?? 0) > 0);
  reader.dispose();
});

test('summaryError with no snapshot becomes an error state, while an empty snapshot keeps prior data', async () => {
  const failed = setup({ cache: new SummaryCache() });
  failed.requests[0]!.resolve(
    emptySummary({ coverage: { summaryError: true, summaryPending: false, indexing: false } }),
  );
  await flush();
  const state = failed.reader.getState();
  assert.equal(state.summary, null);
  assert.equal(state.error, '费用摘要暂时不可用，请稍后重试');
  assert.equal(state.stale, false);
  assert.equal(state.loading, false);
  failed.reader.dispose();

  // A cached summary survives an empty error fallback from the server.
  const cache = new SummaryCache();
  const cached = makeSummary({ totalCostUsd: 40, generatedAt: '2026-12-26T10:00:00.000Z' });
  cache.write(KEY_A, cached, '2026-12-26');
  const kept = setup({ cache });
  kept.requests[0]!.resolve(emptySummary({ coverage: { summaryError: true, summaryPending: false } }));
  await flush();
  assert.equal(kept.reader.getState().summary?.totalCostUsd, 40);
  assert.equal(kept.reader.getState().stale, true);
  assert.equal(kept.reader.getState().error, null);
  kept.reader.dispose();
});

test('costs_source_invalid reports to the binding without showing an error', async () => {
  const harness = setup({ cache: new SummaryCache() });
  harness.requests[0]!.reject(Object.assign(new Error('unknown source'), { sourceInvalid: true }));
  await flush();
  const state = harness.reader.getState();
  assert.equal(harness.sourceInvalidCalls, 1);
  assert.equal(state.error, null);
  assert.equal(state.stale, false);
  assert.equal(state.loading, true);
  harness.reader.dispose();
});

test('an older server without summary flags behaves as settled and keeps polling on indexing', async () => {
  const cache = new SummaryCache();
  const { reader, requests, advance } = setup({ cache });
  const legacyCoverage = { ...coverage({ indexing: true }) } as Partial<CostCoverage>;
  delete legacyCoverage.summaryPending;
  delete legacyCoverage.summaryError;
  const legacy = makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z' });
  // Keep the fields actually absent on the wire.
  const legacySummary = { ...legacy, coverage: legacyCoverage } as unknown as CostSummary;
  assert.equal(isDisplayableSummary(legacySummary), true);
  assert.equal(isSettledSummary(legacySummary), true);
  assert.equal(coverageStatus(legacySummary.coverage)?.text, '正在更新费用索引…');

  requests[0]!.resolve(legacySummary);
  await flush();
  assert.equal(reader.getState().summary, legacySummary);
  assert.equal(reader.getState().stale, false, 'missing summaryError is false');
  assert.equal(cache.read(KEY_A, '2026-12-26'), legacySummary, 'missing summaryPending counts as settled');
  await advance(POLL_INTERVAL_MS);
  assert.equal(requests.length, 2, 'indexing still drives polling');
  reader.dispose();
});

test('coverageStatus keeps the agreed priority order', () => {
  const base = coverage();
  assert.deepEqual(
    coverageStatus({ ...base, pricingStale: true, indexing: true, pendingFiles: 3, summaryPending: true }),
    {
      text: '价格表已更新，正在重算费用…',
      busy: true,
    },
  );
  assert.deepEqual(coverageStatus({ ...base, indexing: true, pendingFiles: 3, summaryPending: true }), {
    text: '正在索引 3 个文件…',
    busy: true,
  });
  assert.deepEqual(coverageStatus({ ...base, indexing: true, pendingFiles: 0, summaryPending: true }), {
    text: '正在更新费用摘要…',
    busy: true,
  });
  assert.deepEqual(coverageStatus({ ...base, indexing: false, pendingFiles: 0, summaryPending: true }), {
    text: '正在更新费用摘要…',
    busy: true,
  });
  assert.deepEqual(coverageStatus({ ...base, indexing: true, pendingFiles: 0, summaryPending: false }), {
    text: '正在更新费用索引…',
    busy: true,
  });
  assert.deepEqual(coverageStatus({ ...base, filesComplete: false }), {
    text: '部分文件尚未索引',
    busy: false,
  });
  assert.equal(coverageStatus({ ...base, filesComplete: true }), null);
  // Older server: absent flags read as false.
  const legacy = coverage() as Partial<CostCoverage>;
  delete legacy.summaryPending;
  delete legacy.summaryError;
  assert.equal(coverageStatus(legacy as CostCoverage)?.text ?? null, null);
});

test('dispose aborts the in-flight request, clears timers and removes the visibility listener', async () => {
  const busyClock = setup({ cache: new SummaryCache() });
  busyClock.requests[0]!.resolve(
    makeSummary({ generatedAt: '2026-12-26T10:00:00.000Z', coverage: { summaryPending: true, indexing: true } }),
  );
  await flush();
  busyClock.reader.notifyRevision();
  busyClock.reader.dispose();
  assert.equal(busyClock.listenerCount, 0, 'visibility listener removed');
  assert.equal(busyClock.clock.pending, 0, 'debounce, throttle, poll and retry timers cleared');
  await busyClock.advance(20_000);
  assert.equal(busyClock.requests.length, 1, 'no timer fires after dispose');
  await busyClock.setVisible(false);
  await busyClock.setVisible(true);
  assert.equal(busyClock.requests.length, 1);

  const inflight = setup({ cache: new SummaryCache() });
  let notifications = 0;
  inflight.reader.subscribe(() => {
    notifications += 1;
  });
  inflight.reader.dispose();
  assert.equal(inflight.requests[0]!.signal.aborted, true);
  const before = inflight.reader.getState();
  inflight.requests[0]!.resolve(makeSummary());
  await flush();
  assert.equal(inflight.reader.getState(), before);
  assert.equal(notifications, 0);
});
