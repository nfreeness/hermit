import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_TURN_END_WINDOWS,
  TURN_END_SETTLE_MS,
  collectWatchReparseIds,
  createPendingWatchFiles,
  createTurnEndRefreshWindow,
  fileSignature,
  fileSignatureAsync,
  markTurnEndBaseline,
  notifyWatchReparse,
  notifyWatchReparseAsync,
  resolveProjectWatchFile,
} from './turn-end-refresh.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-end-refresh-'));

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('file signature covers missing paths, append, truncation and same-size rewrites', () => {
  const file = path.join(root, 'signature.jsonl');
  assert.equal(fileSignature(null), 'missing:null');
  assert.equal(fileSignature(file), `missing:${file}`);

  fs.writeFileSync(file, 'aaaa\n');
  const first = fileSignature(file);
  assert.match(first, /^\d+:\d+:\d+:\d+:\d+$/);
  assert.notEqual(first, fileSignature(file + '.other'));

  fs.appendFileSync(file, 'bbbb\n');
  const appended = fileSignature(file);
  assert.notEqual(appended, first);

  fs.truncateSync(file, 2);
  const truncated = fileSignature(file);
  assert.notEqual(truncated, appended, 'size moving back is a change');

  // Same inode and same size, new content: mtime/ctime nanoseconds move.
  const inodeBefore = fs.statSync(file, { bigint: true }).ino;
  fs.writeFileSync(file, 'cccc');
  const rewritten = fileSignature(file);
  assert.notEqual(rewritten, truncated, 'same-size rewrite is a change');
  assert.equal(fs.statSync(file, { bigint: true }).ino, inodeBefore);
});

test('async watcher reparse awaits the async signature and refresh predicate', async () => {
  const file = path.join(root, 'async-window.jsonl');
  fs.writeFileSync(file, 'a\n');
  assert.equal(await fileSignatureAsync(null), fileSignature(null));
  assert.equal(await fileSignatureAsync(file), fileSignature(file));
  const window = createTurnEndRefreshWindow();
  window.mark('s1', await fileSignatureAsync(file), 1_000);
  fs.appendFileSync(file, 'b\n');
  const notified: string[][] = [];
  const result = await notifyWatchReparseAsync({
    entries: [
      { id: 's1', file },
      { id: 's2', file: null },
    ],
    window,
    now: 1_100,
    isRunning: () => false,
    snapshotFile: () => null,
    needsRefresh: async (id) => id === 's2',
    notify: (ids) => notified.push(ids),
  });
  assert.deepEqual(result, ['s1', 's2']);
  assert.deepEqual(notified, [['s1', 's2']]);
});

test('an idle window triggers once per new version and ignores the unchanged baseline', () => {
  const window = createTurnEndRefreshWindow();
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S0', { running: false, now: 1_100 }), false);
  assert.equal(window.takeChanged('s', 'S1', { running: false, now: 1_200 }), true);
  assert.equal(window.takeChanged('s', 'S1', { running: false, now: 1_300 }), false, 'same version twice');
  assert.equal(window.takeChanged('s', 'S2', { running: false, now: 1_400 }), true, 'each burst in-window');
  assert.equal(window.takeChanged('unknown', 'S0', { running: false, now: 1_500 }), false);
});

test('an expired window does not trigger for an idle session and is cleaned up', () => {
  const window = createTurnEndRefreshWindow();
  window.mark('s', 'S0', 1_000);
  const expired = 1_000 + TURN_END_SETTLE_MS;
  assert.equal(window.takeChanged('s', 'S1', { running: false, now: expired }), false);
  assert.equal(window.size(), 0);
  assert.equal(window.takeChanged('s', 'S2', { running: false, now: expired + 1 }), false);
});

test('a running follow-up gets at most one reparse per window and does not advance its baseline', () => {
  const window = createTurnEndRefreshWindow();
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S1', { running: true, now: 1_100 }), true);
  assert.equal(window.takeChanged('s', 'S2', { running: true, now: 1_200 }), false, 'streaming writes are suppressed');
  assert.equal(
    window.takeChanged('s', 'S1', { running: true, now: 1_300 }),
    false,
    'baseline stayed at the first change',
  );
  // A new turn end resets the allowance and the baseline.
  window.mark('s', 'S3', 1_400);
  assert.equal(window.takeChanged('s', 'S2', { running: true, now: 1_500 }), true);
  assert.equal(window.takeChanged('s', 'S2', { running: true, now: 1_600 }), false);
});

test('an expired running window drains once if its running allowance is unused', () => {
  const window = createTurnEndRefreshWindow();
  const expired = 1_000 + TURN_END_SETTLE_MS;
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S1', { running: true, now: expired }), true);
  assert.equal(window.size(), 0, 'deferred drain removes the entry');
  assert.equal(window.takeChanged('s', 'S2', { running: true, now: expired + 1 }), false);

  // Same signature at expiry is not a change.
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S0', { running: true, now: expired }), false);
  assert.equal(window.size(), 0);

  // Once the running allowance was used inside the window, expiry cannot drain.
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S1', { running: true, now: 1_100 }), true);
  assert.equal(window.takeChanged('s', 'S2', { running: true, now: expired }), false);
  assert.equal(window.size(), 0);
});

test('mark restarts the baseline and TTL, and clears/marks are bounded', () => {
  const window = createTurnEndRefreshWindow();
  window.mark('s', 'S0', 1_000);
  assert.equal(window.takeChanged('s', 'S1', { running: true, now: 1_100 }), true);
  window.mark('s', 'S1', 1_200);
  assert.equal(window.takeChanged('s', 'S1', { running: false, now: 1_300 }), false);
  window.clear('s');
  assert.equal(window.size(), 0);

  for (let index = 0; index < MAX_TURN_END_WINDOWS + 5; index += 1) {
    window.mark(`cap-${index}`, 'S', 1_000 + index);
  }
  assert.equal(window.size(), MAX_TURN_END_WINDOWS);
  assert.equal(window.takeChanged('cap-0', 'S2', { running: false, now: 2_000 }), false, 'oldest evicted');
  assert.equal(window.takeChanged(`cap-${MAX_TURN_END_WINDOWS + 4}`, 'S2', { running: false, now: 2_000 }), true);

  // Expired entries are cleaned on the next mark.
  const later = 1_000 + MAX_TURN_END_WINDOWS + TURN_END_SETTLE_MS + 100;
  window.mark('fresh', 'S', later);
  assert.equal(window.size(), 1);
  window.clearAll();
  assert.equal(window.size(), 0);
});

test('the relative project watcher path resolves to the snapshot absolute file', () => {
  const projectsDir = path.join(root, 'projects');
  const relative = path.join('-repo-project', 'session-1.jsonl');
  const absolute = path.join(projectsDir, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, '{}\n');
  assert.equal(resolveProjectWatchFile(relative, projectsDir), absolute);
  assert.equal(fileSignature(resolveProjectWatchFile(relative, projectsDir)), fileSignature(absolute));
});

test('markTurnEndBaseline prefers the snapshot file and falls back at most once', () => {
  const snapshotFile = path.join(root, 'snapshot.jsonl');
  fs.writeFileSync(snapshotFile, 'one\n');
  let fallbackCalls = 0;
  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'with-snapshot',
    () => snapshotFile,
    () => {
      fallbackCalls += 1;
      return null;
    },
    1_000,
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(window.size(), 1);
  assert.equal(window.takeChanged('with-snapshot', fileSignature(snapshotFile), { running: false, now: 1_100 }), false);

  markTurnEndBaseline(
    window,
    'fallback',
    () => null,
    () => {
      fallbackCalls += 1;
      return snapshotFile;
    },
    1_000,
  );
  assert.equal(fallbackCalls, 1);
  assert.equal(window.takeChanged('fallback', fileSignature(snapshotFile), { running: false, now: 1_100 }), false);

  markTurnEndBaseline(
    window,
    'missing',
    () => null,
    () => null,
    1_000,
  );
  assert.equal(window.takeChanged('missing', fileSignature(null), { running: false, now: 1_100 }), false);

  // A throwing lookup is swallowed and leaves no window.
  const before = window.size();
  assert.doesNotThrow(() =>
    markTurnEndBaseline(
      window,
      'throws',
      () => {
        throw new Error('snapshot unavailable');
      },
      () => null,
      1_000,
    ),
  );
  assert.equal(window.size(), before);
});

function flushFixture(entries: Array<{ id: string; file: string | null }>) {
  const snapshotCalls: string[] = [];
  const refreshCalls: string[] = [];
  const running = new Set<string>();
  const refresh = new Set<string>();
  return {
    snapshotCalls,
    refreshCalls,
    running,
    refresh,
    collect(
      window: ReturnType<typeof createTurnEndRefreshWindow>,
      now: number,
      snapshotFiles = new Map<string, string>(),
    ) {
      return collectWatchReparseIds({
        entries,
        window,
        now,
        isRunning: (id) => running.has(id),
        snapshotFile: (id) => {
          snapshotCalls.push(id);
          return snapshotFiles.get(id) ?? null;
        },
        needsRefresh: (id) => {
          refreshCalls.push(id);
          return refresh.has(id);
        },
      });
    },
  };
}

test('watcher catch-up triggers on real late writes without scanning or using the snapshot path', () => {
  const projectsDir = path.join(root, 'projects-rel');
  const relative = path.join('-repo', 'late.jsonl');
  const eventFile = resolveProjectWatchFile(relative, projectsDir);
  fs.mkdirSync(path.dirname(eventFile), { recursive: true });
  fs.writeFileSync(eventFile, '{}\n');
  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'late',
    () => eventFile,
    () => null,
    1_000,
  );

  const fixture = flushFixture([{ id: 'late', file: eventFile }]);
  assert.deepEqual(fixture.collect(window, 1_100), [], 'same signature does not reparse');
  assert.equal(fixture.snapshotCalls.length, 0, 'the event path is used directly');
  assert.equal(fixture.refreshCalls.length, 1);

  fs.appendFileSync(eventFile, '{"late":1}\n');
  assert.deepEqual(fixture.collect(window, 1_200), ['late']);
  assert.deepEqual(fixture.collect(window, 1_300), [], 'one reparse per observed version');
  assert.equal(fixture.snapshotCalls.length, 0);

  // Missing event path falls back to the snapshot path.
  const fixtureMissing = flushFixture([{ id: 'late', file: null }]);
  fs.appendFileSync(eventFile, '{"late":2}\n');
  assert.deepEqual(fixtureMissing.collect(window, 1_400, new Map([['late', eventFile]])), ['late']);
  assert.deepEqual(fixtureMissing.snapshotCalls, ['late']);
});

test('the catch-up decision always runs before the refresh predicate and merges without duplicates', () => {
  const file = path.join(root, 'merge.jsonl');
  fs.writeFileSync(file, 'a\n');
  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'merge',
    () => file,
    () => null,
    1_000,
  );

  fs.appendFileSync(file, 'b\n');
  const fixture = flushFixture([
    { id: 'merge', file },
    { id: 'merge', file },
  ]);
  fixture.refresh.add('merge');
  assert.deepEqual(fixture.collect(window, 1_100), ['merge']);
  assert.deepEqual(fixture.refreshCalls, ['merge'], 'duplicate entries are evaluated once');

  // The ordinary refresh predicate matched, yet the window baseline advanced:
  // the next flush for the same file must not reparse again.
  fixture.refresh.clear();
  assert.deepEqual(fixture.collect(window, 1_200), [], 'takeChanged was not skipped by a short-circuit');
});

test('queued follow-up and unread-suppressed writes still converge within the window', () => {
  const file = path.join(root, 'follow-up.jsonl');
  fs.writeFileSync(file, 'first\n');
  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'follow-up',
    () => file,
    () => null,
    1_000,
  );
  const fixture = flushFixture([{ id: 'follow-up', file }]);
  fixture.running.add('follow-up');

  // Turn A's final rows land while turn B is already running.
  fs.appendFileSync(file, 'late-a\n');
  assert.deepEqual(fixture.collect(window, 1_100), ['follow-up']);
  // Turn B's streaming writes stay suppressed inside the same window.
  fs.appendFileSync(file, 'stream-b-1\n');
  assert.deepEqual(fixture.collect(window, 1_200), []);
  fs.appendFileSync(file, 'stream-b-2\n');
  assert.deepEqual(fixture.collect(window, 1_300), []);

  // B ends, marks a fresh baseline, then its own late write triggers once.
  markTurnEndBaseline(
    window,
    'follow-up',
    () => file,
    () => null,
    1_400,
  );
  fs.appendFileSync(file, 'late-b\n');
  assert.deepEqual(fixture.collect(window, 1_500), ['follow-up']);
  assert.deepEqual(fixture.collect(window, 1_600), []);

  // The reparse decision is independent of the tracker's unread suppression
  // list: the flush passes every observed entry here.
  const suppressedWindow = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    suppressedWindow,
    'suppressed',
    () => file,
    () => null,
    2_000,
  );
  fs.appendFileSync(file, 'suppressed-write\n');
  const suppressedFixture = flushFixture([{ id: 'suppressed', file }]);
  assert.deepEqual(suppressedFixture.collect(suppressedWindow, 2_100), ['suppressed']);
});

test('watcher wiring drains project events into one deduped reparse notification', () => {
  const projectsDir = path.join(root, 'projects-wiring');
  const relativeA = path.join('-repo', 'wire-a.jsonl');
  const relativeB = path.join('-repo', 'wire-b.jsonl');
  const fileA = path.join(projectsDir, relativeA);
  const fileB = path.join(projectsDir, relativeB);
  fs.mkdirSync(path.dirname(fileA), { recursive: true });
  fs.writeFileSync(fileA, 'a0\n');
  fs.writeFileSync(fileB, 'b0\n');

  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'wire-a',
    () => fileA,
    () => null,
    1_000,
  );
  const pending = createPendingWatchFiles();
  const notifications: Array<{ ids: string[]; options: { reparse: true } }> = [];
  const snapshotCalls: string[] = [];
  const refreshed: string[] = [];

  const flush = (now: number, needsRefresh: (id: string) => boolean) => {
    const entries = pending.take();
    return notifyWatchReparse({
      entries,
      window,
      now,
      isRunning: () => false,
      snapshotFile: (id) => {
        snapshotCalls.push(id);
        return id === 'wire-a' ? fileA : fileB;
      },
      needsRefresh: (id) => {
        refreshed.push(id);
        return needsRefresh(id);
      },
      notify: (ids, options) => {
        notifications.push({ ids: [...ids], options });
      },
    });
  };

  // Relative project events resolve against the watcher root before buffering.
  assert.equal(pending.recordProjectFile('wire-a', relativeA, projectsDir), fileA);
  assert.equal(pending.size, 1);
  assert.deepEqual(
    pending.take().map((entry) => entry.file),
    [fileA],
  );
  assert.equal(pending.size, 0, 'taking entries clears the buffer for the next flush');
  assert.deepEqual(snapshotCalls, []);

  // An event with the same version as the turn-end baseline is not a change.
  pending.recordProjectFile('wire-a', relativeA, projectsDir);
  assert.deepEqual(
    flush(1_100, () => false),
    [],
  );
  assert.deepEqual(notifications, []);
  assert.deepEqual(snapshotCalls, [], 'the event path is used without a snapshot lookup');
  assert.deepEqual(refreshed, ['wire-a']);

  // A late write triggers one reparse; a duplicate event for the same id is
  // folded into the same notification.
  fs.appendFileSync(fileA, 'a1\n');
  pending.recordProjectFile('wire-a', relativeA, projectsDir);
  pending.recordProjectFile('wire-a', relativeA, projectsDir);
  assert.deepEqual(
    flush(1_200, () => false),
    ['wire-a'],
  );
  assert.deepEqual(notifications, [{ ids: ['wire-a'], options: { reparse: true } }]);
  assert.deepEqual(refreshed, ['wire-a', 'wire-a']);
  assert.equal(snapshotCalls.length, 0);

  // The ordinary predicate and the turn-end window merge into one notification
  // without duplicates, and the window still advances when the predicate matches.
  fs.appendFileSync(fileA, 'a2\n');
  pending.recordProjectFile('wire-a', relativeA, projectsDir);
  pending.recordProjectFile('wire-b', relativeB, projectsDir);
  assert.deepEqual(
    flush(1_300, (id) => id === 'wire-b'),
    ['wire-a', 'wire-b'],
  );
  assert.deepEqual(notifications.at(-1), { ids: ['wire-a', 'wire-b'], options: { reparse: true } });
  pending.recordProjectFile('wire-a', relativeA, projectsDir);
  assert.deepEqual(
    flush(1_400, () => false),
    [],
    'the earlier predicate match did not skip advancing the baseline',
  );
  assert.equal(notifications.length, 2);

  // A newer event for the same id overwrites the buffered path.
  pending.recordFile('wire-b', fileA);
  pending.recordFile('wire-b', fileB);
  assert.deepEqual(
    pending.take().map((entry) => entry.file),
    [fileB],
  );
});

test('multiple sessions settle and reparse independently', () => {
  const fileA = path.join(root, 'multi-a.jsonl');
  const fileB = path.join(root, 'multi-b.jsonl');
  fs.writeFileSync(fileA, 'a0\n');
  fs.writeFileSync(fileB, 'b0\n');
  const window = createTurnEndRefreshWindow();
  markTurnEndBaseline(
    window,
    'a',
    () => fileA,
    () => null,
    1_000,
  );
  markTurnEndBaseline(
    window,
    'b',
    () => fileB,
    () => null,
    1_000,
  );

  fs.appendFileSync(fileA, 'a1\n');
  const fixture = flushFixture([
    { id: 'a', file: fileA },
    { id: 'b', file: fileB },
  ]);
  assert.deepEqual(fixture.collect(window, 1_100), ['a']);
  fs.appendFileSync(fileB, 'b1\n');
  assert.deepEqual(fixture.collect(window, 1_200), ['b']);
});
