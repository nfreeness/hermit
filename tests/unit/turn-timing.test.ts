import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as ts from 'typescript';
import type { ServerMsg } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';
import { waitingActivityLabel } from '../../web/src/utils/tools.ts';
import {
  formatWorked,
  frozenTurnForRun,
  turnHeaderStatus,
  workedDuration,
  type FrozenTurn,
} from '../../web/src/utils/turns.ts';

const T0 = Date.UTC(2026, 0, 1, 10, 0, 0);

/** Walk every node below `root`, including nested statements and JSX. */
function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function callsIdentifier(node: ts.Node, name: string): boolean {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
}

function send(state: ReturnType<typeof runsReducer>, message: ServerMsg) {
  return runsReducer(state, { type: 'event', message });
}

function liveWaitState(options: { aborted?: boolean } = {}) {
  let state = runsReducer(emptyRuns, {
    type: 'local-run',
    runId: 'run-1',
    uuid: 't1',
    sessionId: 's1',
    cwd: '/tmp',
    text: 'hi',
    images: [],
    permissionMode: 'default',
  });
  state = send(state, {
    type: 'user_item',
    runId: 'run-1',
    turnStartedAt: new Date(T0).toISOString(),
    turnActiveMs: 0,
    item: { kind: 'user', id: 't1', turnId: 't1', text: 'hi', timestamp: new Date(T0).toISOString() },
  });
  state = send(state, {
    type: 'turn_pause',
    runId: 'run-1',
    sessionId: 's1',
    backgroundTasks: 1,
    turnActiveMs: 64_000,
    ...(options.aborted ? { aborted: true } : {}),
  });
  return state;
}

test('a paused turn shows the waiting label with its frozen time, not completed', () => {
  const state = liveWaitState();
  const run = state.runs['run-1'];
  assert.ok(run);
  assert.equal(run.paused, true);
  assert.equal(run.turnActiveAt, undefined);

  const frozen = frozenTurnForRun(run);
  assert.deepEqual(frozen, { backgroundTasks: 1, workedMs: 64_000, aborted: false });

  const header = turnHeaderStatus({
    active: true,
    frozen,
    // Transcript facts may already be known; they must not turn a paused turn
    // into a finished digest.
    durationMs: 999_000,
    items: [{ timestamp: new Date(T0).toISOString() }],
    startedAt: new Date(T0).toISOString(),
  });
  assert.equal(header.kind, 'frozen-waiting');
  if (header.kind !== 'frozen-waiting') return;
  assert.equal(header.label, '等待后台任务');
  assert.equal(header.workedMs, 64_000);
  assert.equal(header.workedText, '已工作 1分04秒');
  assert.ok(!header.workedText.includes('已完成'));
});

test('a paused run with no live task says it is continuing processing', () => {
  const run = { paused: true, ended: false, aborted: false, backgroundTasks: 0, turnActiveMs: 5_000 };
  assert.deepEqual(frozenTurnForRun(run), { backgroundTasks: 0, workedMs: 5_000, aborted: false });
  assert.equal(waitingActivityLabel(1), '等待后台任务');
  assert.equal(waitingActivityLabel(0), '继续处理中');
  assert.equal(waitingActivityLabel(undefined), '继续处理中');
  assert.equal(frozenTurnForRun({ ...run, paused: false }), undefined);
  assert.equal(frozenTurnForRun({ ...run, ended: true }), undefined);
});

test('a locale switch repaints the paused label and worked text, not the frozen snapshot', () => {
  const scope = globalThis as typeof globalThis & { __linguiTestTranslate?: (message: string) => string };
  const previous = scope.__linguiTestTranslate;
  let english = false;
  scope.__linguiTestTranslate = (message) => {
    if (!english) return message;
    return message
      .replace('等待后台任务', 'Waiting on background tasks')
      .replace('继续处理中', 'Still working')
      .replace('已工作', 'Worked');
  };
  try {
    const frozen = frozenTurnForRun({
      paused: true,
      ended: false,
      aborted: false,
      backgroundTasks: 1,
      turnActiveMs: 64_000,
    });
    assert.ok(frozen);
    assert.equal('label' in frozen, false, 'the memo holds facts only, no translated string');
    assert.deepEqual(frozen, { backgroundTasks: 1, workedMs: 64_000, aborted: false });

    const before = turnHeaderStatus({ active: true, frozen, items: [], startedAt: null });
    assert.equal(before.kind, 'frozen-waiting');
    if (before.kind !== 'frozen-waiting') return;
    assert.equal(before.label, '等待后台任务');
    assert.equal(before.workedText, '已工作 1分04秒');

    english = true;
    const after = turnHeaderStatus({ active: true, frozen, items: [], startedAt: null });
    assert.equal(after.kind, 'frozen-waiting');
    if (after.kind !== 'frozen-waiting') return;
    assert.equal(after.label, 'Waiting on background tasks', 'the label follows the active catalog');
    assert.equal(after.workedText, 'Worked 1分04秒');
  } finally {
    if (previous === undefined) delete scope.__linguiTestTranslate;
    else scope.__linguiTestTranslate = previous;
  }
});

test('the first model frame after a pause returns to working from the frozen time', () => {
  let state = liveWaitState();
  const pausedRun = state.runs['run-1'];
  assert.ok(pausedRun && frozenTurnForRun(pausedRun));

  state = send(state, {
    type: 'assistant_started',
    runId: 'run-1',
    itemId: 'a1',
    timestamp: null,
    turnId: 't1',
    turnActiveMs: 64_000,
  });
  const run = state.runs['run-1'];
  assert.ok(run);
  assert.equal(run.paused, false);
  assert.equal(run.turnActiveMs, 64_000, 'the clock resumes from the frozen bank');
  assert.equal(typeof run.turnActiveAt, 'number', 'a new working segment starts ticking');
  assert.equal(frozenTurnForRun(run), undefined);

  const header = turnHeaderStatus({ active: true, items: [], durationMs: undefined, startedAt: null });
  assert.deepEqual(header, { kind: 'working', label: '工作中' });
});

test('a paused aborted turn shows cancelled with its frozen time, then resumes on output', () => {
  let state = liveWaitState({ aborted: true });
  const pausedRun = state.runs['run-1'];
  assert.ok(pausedRun);
  assert.equal(pausedRun.aborted, true);

  const frozen = frozenTurnForRun(pausedRun);
  assert.deepEqual(frozen, { backgroundTasks: 1, workedMs: 64_000, aborted: true });

  const header = turnHeaderStatus({
    active: true,
    frozen,
    aborted: true,
    // A longer duration/span must not replace the frozen bank.
    durationMs: 999_000,
    items: [{ timestamp: '2025-12-31T09:00:00.000Z' }, { timestamp: '2026-01-01T10:00:00.000Z' }],
    startedAt: '2025-12-31T09:00:00.000Z',
  });
  assert.equal(header.kind, 'frozen-cancelled');
  if (header.kind !== 'frozen-cancelled') return;
  assert.equal(header.text, '已取消 1分04秒');
  assert.equal(header.workedMs, 64_000);
  assert.ok(!header.text.includes('已完成'));
  assert.ok(!header.text.includes('等待后台任务'));

  // The runner clears the pause/abort on the wake-up turn; the UI returns to
  // working from the same bank even though the old `run.aborted` flag was true.
  state = send(state, {
    type: 'assistant_started',
    runId: 'run-1',
    itemId: 'a2',
    timestamp: null,
    turnId: 't1',
    turnActiveMs: 64_000,
  });
  const resumed = state.runs['run-1'];
  assert.ok(resumed);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.turnActiveMs, 64_000);
  assert.equal(typeof resumed.turnActiveAt, 'number');
  assert.equal(frozenTurnForRun(resumed), undefined);
  const resumedHeader = turnHeaderStatus({
    active: true,
    frozen: undefined,
    aborted: true,
    items: [],
    startedAt: null,
  });
  assert.deepEqual(resumedHeader, { kind: 'working', label: '工作中' });
});

test('ended takes priority over a stale frozen value', () => {
  const frozen: FrozenTurn = { backgroundTasks: 1, workedMs: 64_000, aborted: false };
  const completed = turnHeaderStatus({ active: false, frozen, items: [], durationMs: 64_000, startedAt: null });
  assert.deepEqual(completed, { kind: 'digest', text: '已完成 1分04秒', workedMs: 64_000 });

  const aborted = turnHeaderStatus({ active: false, frozen, aborted: true, items: [], durationMs: 64_000 });
  assert.equal(aborted.kind === 'digest' ? aborted.text : '', '已取消 1分04秒');

  const shutdown = turnHeaderStatus({ active: false, frozen, shutdown: true, items: [], durationMs: 64_000 });
  assert.equal(shutdown.kind === 'digest' ? shutdown.text : '', '已中断 1分04秒');
});

test('workedDuration prefers an explicit duration over the row span', () => {
  const items = [{ timestamp: '2026-01-01T10:00:00.000Z' }, { timestamp: '2026-01-01T10:02:00.000Z' }];
  assert.equal(workedDuration(items, 5_000, '2026-01-01T10:00:00.000Z'), 5_000);
  assert.equal(workedDuration(items, undefined, '2026-01-01T10:00:00.000Z'), 120_000);
  assert.equal(workedDuration(items, 0, '2026-01-01T10:00:00.000Z'), 120_000, 'zero is not a duration');
  assert.equal(workedDuration([], undefined, null), 0);
  assert.equal(formatWorked(500), '1秒');
  assert.equal(formatWorked(0), '');
});

test('TurnViewImpl repaints its status header after the Lingui catalog activates', () => {
  // The locale provider activates the new catalog in an effect, after its
  // context render; `useLocale` alone repaints with the old catalog and waits
  // for an unrelated update. TurnViewImpl must subscribe to Lingui's active
  // context (as TurnSegment does) and compute its header on every render.
  const source = ts.createSourceFile(
    'Message.tsx',
    readFileSync(new URL('../../web/src/components/Message.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let body: ts.ConciseBody | undefined;
  walk(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'TurnViewImpl') body = node.body;
  });
  assert.ok(body, 'TurnViewImpl is declared in Message.tsx');

  let subscribesToCatalog = false;
  let computesHeader = false;
  walk(body, (node) => {
    if (callsIdentifier(node, 'useLingui')) subscribesToCatalog = true;
    if (callsIdentifier(node, 'turnHeaderStatus')) computesHeader = true;
  });
  assert.equal(subscribesToCatalog, true, 'TurnViewImpl must call useLingui to repaint after catalog activation');
  assert.equal(computesHeader, true, 'the status header must be derived at render time, not cached');
});
