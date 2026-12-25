/**
 * W0 four-list validation collector.
 *
 * Runs against an isolated generated sandbox and records:
 * - field invalidation: state mutations (pin/unread/archive) change the list
 *   representation and `/sessions/changes` reports the mutated row;
 * - slow WebSocket connection: unbounded server-side buffered growth while a
 *   client stops reading, then drain/recovery after it resumes;
 * - SQLite/read-model v11 import state and current disk sizes.
 *
 * The per-route parser spy is recorded by
 * `server/src/http/route-parser-spy.test.ts` (set HERMIT_PERF_SPY_OUT to write
 * its JSON evidence).
 *
 * The JSON report is evidence in `tmp/`; the frozen thresholds live in
 * `tests/perf/perf-budgets.json`.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { argValue, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';
import { READ_MODEL_VERSION, STORE_SCHEMA_VERSION } from '../server/src/read-model/store-schema.ts';

enforcePerfNodeVersion({ repoRoot });

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { WebSocket } = require('ws');
const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-validate.json')));

function walk(dir, suffix, found = []) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, suffix, found);
    else if (entry.name.endsWith(suffix)) found.push(full);
  }
  return found;
}

function transcriptFile(claudeDir, sessionId) {
  return walk(path.join(claudeDir, 'projects'), '.jsonl').find((file) => path.basename(file) === `${sessionId}.jsonl`);
}

const sandbox = await startPerfSandbox('validate');
let report = null;
try {
  const indexStatus = await sandbox.waitReady();
  const api = async (method, route, body) => {
    const response = await fetch(`${sandbox.baseUrl}/api${route}`, {
      method,
      headers: {
        ...sandbox.headers,
        'accept-encoding': 'identity',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, etag: response.headers.get('etag'), body: parsed };
  };

  const listInitial = await api('GET', '/sessions?compact=1');
  const sessions = Array.isArray(listInitial.body) ? listInitial.body : [];
  const targetId = sessions[0]?.id ?? sessions.find((row) => row.id)?.id ?? null;
  if (!targetId) throw new Error('validation corpus returned no sessions');

  const fieldInvalidation = [];
  const mutations = [
    {
      field: 'pinnedAt',
      route: `/sessions/${encodeURIComponent(targetId)}/pin`,
      bodies: [{ pinned: true }, { pinned: false }],
      read: (row) => row.pinnedAt ?? null,
      expect: (body, value) => Boolean(value) === Boolean(body.pinned),
    },
    {
      field: 'unreadAt',
      route: `/sessions/${encodeURIComponent(targetId)}/unread`,
      bodies: [{ unread: true }, { unread: false }],
      read: (row) => row.unreadAt ?? null,
      expect: (body, value) => Boolean(value) === Boolean(body.unread),
    },
    {
      field: 'archivedAt',
      route: `/sessions/${encodeURIComponent(targetId)}/archive`,
      bodies: [{ archived: true }, { archived: false }],
      read: (row) => row.archivedAt ?? null,
      expect: (body, value) => Boolean(value) === Boolean(body.archived),
    },
    {
      field: 'preferredModel',
      route: `/sessions/${encodeURIComponent(targetId)}/model`,
      bodies: [{ model: 'claude-opus-5' }, { model: null }],
      read: (row) => row.preferredModel ?? null,
      expect: (body, value) => (value ?? null) === (body.model ?? null),
    },
  ];
  const failures = [];
  const expect = (condition, message) => {
    if (!condition) failures.push(message);
  };
  for (const mutation of mutations) {
    let previous = await api('GET', '/sessions?compact=1');
    for (const body of mutation.bodies) {
      const write = await api('POST', mutation.route, body);
      await sleep(80);
      const next = await api('GET', '/sessions?compact=1');
      const nextRow = Array.isArray(next.body) ? next.body.find((row) => row.id === targetId) : null;
      const changes = await api('POST', '/sessions/changes', { ids: [targetId] });
      const changedIds = Array.isArray(changes.body?.sessions) ? changes.body.sessions.map((row) => row.id) : [];
      const rowValue = nextRow === null ? null : mutation.read(nextRow);
      const entry = {
        field: mutation.field,
        request: body,
        status: write.status,
        etagChanged: previous.etag !== next.etag || JSON.stringify(previous.body) !== JSON.stringify(next.body),
        rowValue,
        rowMatches: mutation.expect(body, rowValue),
        changesReportsId: changedIds.includes(targetId),
      };
      fieldInvalidation.push(entry);
      expect(entry.status === 200, `${mutation.field} write status ${entry.status}`);
      expect(entry.etagChanged, `${mutation.field} did not change list/ETag for ${JSON.stringify(body)}`);
      expect(
        entry.rowMatches,
        `${mutation.field} row value ${JSON.stringify(entry.rowValue)} for ${JSON.stringify(body)}`,
      );
      expect(entry.changesReportsId, `/sessions/changes missing ${mutation.field} target id`);
      previous = next;
    }
  }

  // Slow reader: pause the client socket, drive real broadcast frames until the
  // server's send buffer grows, then resume and wait for it to drain.
  const slowWs = {
    iterations: 0,
    payloadBytes: 32 * 1024,
    patchStatus: null,
    peakBufferedBytes: 0,
    afterResumeBytes: null,
    framesReceived: 0,
    recovered: false,
  };
  const ticket = (await api('POST', '/ws-ticket')).body;
  if (ticket && typeof ticket.ticket === 'string') {
    const ws = new WebSocket(`ws://127.0.0.1:${sandbox.port}/ws?ticket=${encodeURIComponent(ticket.ticket)}`);
    await once(ws, 'open');
    let frames = 0;
    ws.on('message', () => {
      frames += 1;
    });
    ws._socket.pause();
    const largeModel = 'pref-'.repeat(Math.ceil(slowWs.payloadBytes / 5)).slice(0, slowWs.payloadBytes);
    for (let i = 0; i < 120; i += 1) {
      const patch = await api('PATCH', '/preferences', {
        defaultModel: i % 2 === 0 ? largeModel : largeModel.slice(1),
      });
      slowWs.patchStatus = patch.status;
      if (patch.status !== 200) break;
      slowWs.iterations += 1;
      if (i % 4 === 3) {
        const perf = await api('GET', '/diagnostics/perf');
        const buffered = perf.body?.queues?.hub?.maxBufferedAmountBytes ?? 0;
        if (buffered > slowWs.peakBufferedBytes) slowWs.peakBufferedBytes = buffered;
        if (buffered > 0) break;
      }
    }
    ws._socket.resume();
    let quiet = 0;
    let lastFrames = frames;
    for (let i = 0; i < 50; i += 1) {
      await sleep(100);
      const perf = await api('GET', '/diagnostics/perf');
      const buffered = perf.body?.queues?.hub?.bufferedAmountBytes ?? 0;
      slowWs.afterResumeBytes = buffered;
      if (buffered === 0 && frames > 0) quiet += 1;
      else quiet = 0;
      if (frames === lastFrames && quiet >= 3) break;
      lastFrames = frames;
    }
    slowWs.framesReceived = frames;
    slowWs.recovered = ws.readyState === WebSocket.OPEN && slowWs.afterResumeBytes === 0 && frames > 0;
    ws.close();
    if (slowWs.iterations > 0) await api('PATCH', '/preferences', { defaultModel: null });
  }

  expect(slowWs.patchStatus === 200, `slow connection first broadcast status ${slowWs.patchStatus}`);
  expect(slowWs.iterations > 0, 'slow connection sent no broadcast frames');
  expect(
    slowWs.peakBufferedBytes > 0,
    `slow connection did not accumulate server buffered bytes (peak ${slowWs.peakBufferedBytes})`,
  );
  expect(slowWs.recovered, 'slow connection did not drain and recover after resuming');
  expect(slowWs.afterResumeBytes === 0, `slow connection buffered bytes after resume ${slowWs.afterResumeBytes}`);
  expect(slowWs.framesReceived > 0, 'slow connection received no frames after resume');

  // Read-model SQLite persisted state, WAL convergence, permissions and disk
  // sizes. The legacy JSON projection is imported once and must be gone.
  const dbFile = path.join(sandbox.sandbox, 'read-model.sqlite');
  const legacyFile = path.join(sandbox.sandbox, 'read-model.json');
  const budgets = JSON.parse(readFileSync(path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json'), 'utf8'));
  const expectedVersion = READ_MODEL_VERSION;
  const expectedSchema = STORE_SCHEMA_VERSION;

  function inspectStore() {
    if (!existsSync(dbFile)) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbFile, { readOnly: true });
      const meta = {};
      for (const row of db.prepare('SELECT key, value FROM meta').all()) {
        if (typeof row.key === 'string') meta[row.key] = row.value;
      }
      const userVersion = Object.values(db.prepare('PRAGMA user_version').get() ?? {})[0] ?? null;
      const quickCheck = Object.values(db.prepare('PRAGMA quick_check').get() ?? {})[0] ?? null;
      return { meta, userVersion, quickCheck };
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
    }
  }

  function fileMode(file) {
    try {
      return statSync(file).mode & 0o777;
    } catch {
      return null;
    }
  }

  let serverPerf = null;
  let storeSettled = false;
  for (let i = 0; i < 300; i += 1) {
    const perf = await api('GET', '/diagnostics/perf');
    serverPerf = perf.body;
    const store = serverPerf?.readModelStore;
    if (store && store.totalBytes > 0 && store.writes > 0 && store.loading === false && !existsSync(legacyFile)) {
      storeSettled = true;
      break;
    }
    await sleep(100);
  }
  expect(storeSettled, 'SQLite read-model store did not persist and settle');
  // Idle maintenance truncates the WAL after the debounce quiet window.
  let walConverged = false;
  for (let i = 0; i < 80; i += 1) {
    const perf = await api('GET', '/diagnostics/perf');
    serverPerf = perf.body;
    if (
      (serverPerf?.readModelStore?.walBytes ?? -1) === 0 &&
      (serverPerf?.readModelStore?.checkpointTruncates ?? 0) > 0
    ) {
      walConverged = true;
      break;
    }
    await sleep(100);
  }
  expect(walConverged, 'read-model WAL did not converge to 0 via TRUNCATE checkpoint');
  expect(!existsSync(legacyFile), 'legacy read-model.json was left behind after import');
  const storeSnapshot = inspectStore();
  const persistedVersion =
    storeSnapshot?.meta?.read_model_version !== undefined ? Number(storeSnapshot.meta.read_model_version) : null;
  const persistedSchema =
    storeSnapshot?.userVersion !== null && storeSnapshot?.userVersion !== undefined
      ? Number(storeSnapshot.userVersion)
      : null;
  expect(persistedVersion === expectedVersion, `persisted read-model version ${persistedVersion}`);
  expect(persistedSchema === expectedSchema, `persisted store schema version ${persistedSchema}`);
  expect(storeSnapshot?.quickCheck === 'ok', `SQLite quick_check ${storeSnapshot?.quickCheck}`);

  const permissions = {
    dirMode: fileMode(sandbox.sandbox),
    dbMode: fileMode(dbFile),
    walMode: fileMode(`${dbFile}-wal`),
    shmMode: fileMode(`${dbFile}-shm`),
  };
  expect(permissions.dirMode === 0o700, `state directory mode ${permissions.dirMode?.toString(8)}`);
  expect(permissions.dbMode === 0o600, `read-model.sqlite mode ${permissions.dbMode?.toString(8)}`);
  for (const suffix of ['wal', 'shm']) {
    const mode = permissions[`${suffix}Mode`];
    if (mode !== null) expect(mode === 0o600, `read-model.sqlite-${suffix} mode ${mode?.toString(8)}`);
  }

  // Cold-start load check: restart the same sandbox without wiping its state
  // and confirm the persisted v11 projection is the one loaded at boot.
  await sandbox.stop({ preserve: true });
  const restarted = await startPerfSandbox('validate', { preserve: true });
  let loadedVersion = null;
  let restartedStore = null;
  let sessionsAfterRestart = 0;
  try {
    await restarted.waitReady();
    const statusResponse = await fetch(`${restarted.baseUrl}/api/diagnostics/perf`, { headers: restarted.headers });
    const restartedPerf = await statusResponse.json();
    loadedVersion = restartedPerf?.disk?.readModelVersion ?? null;
    restartedStore = restartedPerf?.readModelStore ?? null;
    const listResponse = await fetch(`${restarted.baseUrl}/api/sessions?compact=1`, { headers: restarted.headers });
    const list = await listResponse.json();
    sessionsAfterRestart = Array.isArray(list) ? list.length : 0;
  } finally {
    await restarted.stop();
  }

  const sqliteCacheKib = serverPerf?.disk?.sqlite?.cacheSizeKib;
  const sqliteCacheBytes =
    typeof sqliteCacheKib === 'number' && Number.isFinite(sqliteCacheKib) ? Math.abs(sqliteCacheKib) * 1024 : Infinity;
  const abs = budgets.nightly.ledger.absolute;
  const store = serverPerf?.readModelStore;
  const storeQueue = store?.queued;
  const withinNightlyCeilings =
    Boolean(store) &&
    store.totalBytes <= abs['server.readModelStoreBytes'] &&
    store.dbBytes <= abs['server.readModelStoreDbBytes'] &&
    store.walBytes <= abs['server.readModelStoreWalBytes'] &&
    store.shmBytes <= abs['server.readModelStoreShmBytes'] &&
    typeof store.cacheBytes === 'number' &&
    store.cacheBytes > 0 &&
    store.cacheBytes <= abs['server.readModelStoreCacheBytes'] &&
    typeof store.mmapSizeBytes === 'number' &&
    store.mmapSizeBytes <= abs['server.readModelStoreMmapBytes'] &&
    store.mode === 'sqlite' &&
    store.available === true &&
    store.loading === false &&
    store.fallback === false &&
    store.journalMode === 'wal' &&
    typeof store.walAutocheckpointPages === 'number' &&
    store.walAutocheckpointPages > 0 &&
    storeQueue.sessions <= abs['server.readModelStoreQueuedSessions'] &&
    storeQueue.ignored <= abs['server.readModelStoreQueuedIgnored'] &&
    (serverPerf?.disk?.readModelBytes ?? Infinity) <= abs['server.diskReadModelBytes'] &&
    (serverPerf?.disk?.costs
      ? serverPerf.disk.costs.dbBytes + serverPerf.disk.costs.walBytes + serverPerf.disk.costs.shmBytes
      : Infinity) <= abs['server.diskCostsBytes'] &&
    sqliteCacheBytes <= abs['server.sqliteCacheBytes'];
  expect(store?.mode === 'sqlite', `read-model store mode ${store?.mode}`);
  expect(store?.fallback === false, `read-model store fell back: ${store?.fallbackReason}`);
  expect(store?.journalMode === 'wal', `read-model journal mode ${store?.journalMode}`);
  expect(store?.loading === false, 'read-model store still loading after settle');
  expect(typeof store?.cacheBytes === 'number' && store.cacheBytes > 0, 'read-model cache budget missing');
  expect(typeof store?.mmapSizeBytes === 'number' && store.mmapSizeBytes > 0, 'read-model mmap budget missing');
  expect(withinNightlyCeilings, 'read-model/SQLite disk sizes exceed nightly ceilings');
  expect(
    typeof serverPerf?.disk?.sqlite?.pageCount === 'number' && serverPerf.disk.sqlite.pageCount > 0,
    'SQLite page_count missing',
  );
  expect(
    typeof serverPerf?.disk?.sqlite?.freelistCount === 'number' && serverPerf.disk.sqlite.freelistCount >= 0,
    'SQLite freelist_count missing',
  );
  expect(loadedVersion === persistedVersion, `cold-start loaded read-model version ${loadedVersion}`);
  expect(restartedStore?.loading === false && restartedStore?.fallback === false, 'restarted store state invalid');
  expect(sessionsAfterRestart > 0, 'cold-start loaded projection returned no sessions');

  report = {
    kind: 'perf-validate',
    version: 1,
    createdAt: new Date().toISOString(),
    indexStatus,
    fieldInvalidation,
    slowConnection: slowWs,
    sqliteV11: {
      persistedVersion,
      persistedSchema,
      serverReportedVersion: serverPerf?.disk?.readModelVersion ?? null,
      loadedAfterRestartVersion: loadedVersion,
      sessionsAfterRestart,
      legacyJsonRemoved: !existsSync(legacyFile),
      store: store ?? null,
      restartedStore: restartedStore ?? null,
      permissions,
      walConverged,
      costsBytes: serverPerf?.disk?.costs ?? null,
      sqlite: serverPerf?.disk?.sqlite ?? null,
      sqliteCacheBytes,
      withinNightlyCeilings,
    },
    transcriptPathPresent: transcriptFile(sandbox.claudeDir, targetId) !== null,
    failures,
    pass: failures.length === 0,
  };
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        out: outFile,
        fieldInvalidation: fieldInvalidation.length,
        slowConnection: slowWs,
        sqliteV11: report.sqliteV11,
        failures,
        pass: report.pass,
      },
      null,
      2,
    ),
  );
  if (!report.pass) process.exitCode = 1;
} finally {
  await sandbox.stop();
}
