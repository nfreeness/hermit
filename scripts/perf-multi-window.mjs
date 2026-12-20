/**
 * Multi-window fanout, duplicate-request coalescing and slow-connection queue
 * benchmark (W5/W6).
 *
 * Runs against an isolated sandbox server and measures:
 * - global `sessions_changed` fanout across N WebSocket windows, including a
 *   `viewingOnly` window;
 * - concurrent identical `POST /api/sessions/changes` requests from all
 *   windows: requests vs. builds vs. project listings;
 * - a paused slow connection: per-connection outbound queue bounds (W4) and
 *   recovery/close behavior.
 *
 *   pnpm perf:multi-window --check --mode ci --out tmp/perf-multi-window.json
 */
import { once } from 'node:events';
import net from 'node:net';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { argValue, flag, gitInfo, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';

const require = createRequire(new URL('../server/package.json', import.meta.url));
const { WebSocket } = require('ws');

const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-multi-window.json')));
const budgetFile = path.resolve(
  repoRoot,
  argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')),
);
const mode = argValue('mode', 'ci');
const check = flag('check');
const windowCountArg = Number(argValue('windows', '4'));
const windowsCount = Number.isFinite(windowCountArg) && windowCountArg >= 2 ? Math.round(windowCountArg) : 4;

enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile });

const sandbox = await startPerfSandbox('multi-window');
let report = null;
const sockets = [];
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
    return { status: response.status, body: parsed, bytes: Buffer.byteLength(text) };
  };
  const perfSnapshot = async () => (await api('GET', '/diagnostics/perf')).body;

  /**
   * Send `count` identical POSTs pipelined on one keep-alive socket so the
   * server receives the whole multi-window burst before the first async build
   * finishes. Returns parsed status/body/bytes for each response.
   */
  const pipelinedPost = (route, body, count) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const head = [
        `POST /api${route} HTTP/1.1`,
        `Host: 127.0.0.1:${sandbox.port}`,
        `Authorization: Bearer ${sandbox.token}`,
        'Accept-Encoding: identity',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: keep-alive',
        '',
        '',
      ].join('\r\n');
      const request = `${head}${payload}`;
      const socket = net.createConnection({ host: '127.0.0.1', port: sandbox.port });
      const responses = [];
      let buffer = Buffer.alloc(0);
      const parse = () => {
        while (responses.length < count) {
          const headerEnd = buffer.indexOf('\r\n\r\n');
          if (headerEnd < 0) return;
          const headerText = buffer.subarray(0, headerEnd).toString('latin1');
          const match = /content-length:\s*(\d+)/i.exec(headerText);
          if (!match) return;
          const length = Number(match[1]);
          const bodyStart = headerEnd + 4;
          if (buffer.length < bodyStart + length) return;
          const bodyText = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
          const status = Number(/^HTTP\/1\.1 (\d+)/.exec(headerText)?.[1] ?? 0);
          let parsed = null;
          try {
            parsed = JSON.parse(bodyText);
          } catch {
            parsed = bodyText;
          }
          responses.push({ status, body: parsed, bytes: Buffer.byteLength(bodyText) });
          buffer = buffer.subarray(bodyStart + length);
        }
        if (responses.length === count) {
          socket.end();
          resolve(responses);
        }
      };
      socket.on('connect', () => {
        for (let i = 0; i < count; i += 1) socket.write(request);
      });
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        parse();
      });
      socket.on('error', reject);
      socket.on('close', () => {
        if (responses.length === count) resolve(responses);
        else if (responses.length > 0)
          reject(new Error(`pipelined responses incomplete: ${responses.length}/${count}`));
      });
    });

  const initialList = await api('GET', '/sessions?compact=1');
  const sessions = Array.isArray(initialList.body) ? initialList.body : [];
  const ids = sessions
    .map((row) => row.id)
    .filter((id) => typeof id === 'string')
    .slice(0, 5);
  if (ids.length < 2) throw new Error('multi-window benchmark corpus needs at least two sessions');
  const targetId = ids[0];
  const otherId = ids[1];

  async function openClient({ viewingOnly = false, sessionId = null, capabilities = ['resync'] } = {}) {
    const ticket = await api('POST', '/ws-ticket');
    const ws = new WebSocket(`ws://127.0.0.1:${sandbox.port}/ws?ticket=${encodeURIComponent(ticket.body.ticket)}`);
    const client = {
      ws,
      frames: [],
      bytes: 0,
      sessionsChanged: 0,
      sessionsChangedBytes: 0,
      closed: false,
    };
    sockets.push(ws);
    ws.on('message', (raw) => {
      const text = raw.toString();
      client.bytes += Buffer.byteLength(text);
      let message = null;
      try {
        message = JSON.parse(text);
      } catch {
        message = null;
      }
      if (message?.type === 'sessions_changed') {
        client.sessionsChanged += 1;
        client.sessionsChangedBytes += Buffer.byteLength(text);
      }
      client.frames.push(message);
    });
    ws.on('close', () => {
      client.closed = true;
    });
    await once(ws, 'open');
    for (let i = 0; i < 100 && !client.frames.some((message) => message?.type === 'hello'); i += 1) {
      await sleep(10);
    }
    ws.send(
      JSON.stringify({
        type: 'client_state',
        visible: true,
        sessionId,
        viewingOnly,
        ...(capabilities ? { capabilities } : {}),
      }),
    );
    return client;
  }

  // ---- fanout across windows (one of them viewingOnly) -------------------
  const clients = [];
  for (let i = 0; i < windowsCount; i += 1) {
    clients.push(
      await openClient({ viewingOnly: i === windowsCount - 1, sessionId: i === windowsCount - 1 ? otherId : targetId }),
    );
  }
  await sleep(100);
  const perfBeforeFanout = await perfSnapshot();
  for (const client of clients) {
    client.sessionsChanged = 0;
    client.sessionsChangedBytes = 0;
  }
  const broadcastsToSend = 12;
  for (let i = 0; i < broadcastsToSend; i += 1) {
    const write = await api('POST', `/sessions/${encodeURIComponent(targetId)}/unread`, { unread: i % 2 === 0 });
    if (write.status !== 200) {
      throw new Error(
        `unread mutation failed: ${write.status} ${JSON.stringify(write.body)} ${sandbox.output().slice(-1000)}`,
      );
    }
    // The read model batches sessions_changed for 300ms; space mutations so
    // each one produces one observed broadcast.
    await sleep(350);
  }
  await sleep(150);
  const perfAfterFanout = await perfSnapshot();
  const totalFrames = clients.reduce((sum, client) => sum + client.sessionsChanged, 0);
  const totalBytes = clients.reduce((sum, client) => sum + client.sessionsChangedBytes, 0);
  const hubBefore = perfBeforeFanout?.queues?.hub ?? {};
  const hubAfter = perfAfterFanout?.queues?.hub ?? {};
  const broadcastsDelta = (hubAfter.broadcasts ?? 0) - (hubBefore.broadcasts ?? 0);
  const broadcastFramesDelta = (hubAfter.broadcastFrames ?? 0) - (hubBefore.broadcastFrames ?? 0);
  const broadcastBytesDelta = (hubAfter.broadcastBytes ?? 0) - (hubBefore.broadcastBytes ?? 0);
  const fanout = {
    windows: clients.length,
    broadcastsSent: broadcastsToSend,
    broadcastsObserved: broadcastsDelta,
    framesReceived: totalFrames,
    framesPerBroadcast: broadcastsDelta > 0 ? totalFrames / broadcastsDelta : 0,
    bytesReceived: totalBytes,
    bytesPerBroadcast: broadcastsDelta > 0 ? totalBytes / broadcastsDelta : 0,
    serverFramesPerBroadcast: broadcastsDelta > 0 ? broadcastFramesDelta / broadcastsDelta : 0,
    serverBytesPerBroadcast: broadcastsDelta > 0 ? broadcastBytesDelta / broadcastsDelta : 0,
    viewingOnlyClients: hubAfter.viewingOnlyClients ?? 0,
    viewingOnlyFrames: clients[clients.length - 1].sessionsChanged,
  };

  // ---- duplicate /sessions/changes requests ------------------------------
  const changesBefore = (await perfSnapshot())?.sessionsChanges ?? {};
  const requestsPerWindow = 5;
  const requestCount = clients.length * requestsPerWindow;
  const changesResponses = await pipelinedPost('/sessions/changes', { ids: [targetId, otherId] }, requestCount);
  const requests = changesResponses;
  const changesAfter = (await perfSnapshot())?.sessionsChanges ?? {};
  const changes = {
    requestsSent: requests.length,
    okResponses: changesResponses.filter((response) => response.status === 200).length,
    responseBytes: changesResponses.reduce((sum, response) => sum + response.bytes, 0),
    serverRequests: (changesAfter.requests ?? 0) - (changesBefore.requests ?? 0),
    builds: (changesAfter.builds ?? 0) - (changesBefore.builds ?? 0),
    coalesced: (changesAfter.coalesced ?? 0) - (changesBefore.coalesced ?? 0),
    projectsCalls: (changesAfter.projectsCalls ?? 0) - (changesBefore.projectsCalls ?? 0),
    maxInFlight: changesAfter.maxInFlight ?? 0,
  };

  // ---- slow connection: outbound queue bound + recovery ------------------
  const slow = await openClient({ sessionId: targetId });
  slow.ws._socket.pause();
  const largeModel = 'pref-'.repeat(Math.ceil((32 * 1024) / 5)).slice(0, 32 * 1024);
  let slowClosed = false;
  let slowRecovered = false;
  let slowMaxQueuedBytes = 0;
  let slowMaxQueuedFrames = 0;
  let slowMaxBufferedBytes = 0;
  let slowFrames = 0;
  slow.ws.on('message', () => {
    slowFrames += 1;
  });
  let lastStatus = null;
  for (let i = 0; i < 160; i += 1) {
    const patch = await api('PATCH', '/preferences', {
      defaultModel: i % 2 === 0 ? largeModel : largeModel.slice(1),
    });
    lastStatus = patch.status;
    if (patch.status !== 200) break;
    if (i % 4 === 3) {
      const snapshot = await perfSnapshot();
      const hub = snapshot?.queues?.hub ?? {};
      slowMaxQueuedBytes = Math.max(slowMaxQueuedBytes, hub.outboundMaxQueuedBytes ?? 0);
      slowMaxQueuedFrames = Math.max(slowMaxQueuedFrames, hub.outboundMaxQueuedFrames ?? 0);
      slowMaxBufferedBytes = Math.max(slowMaxBufferedBytes, hub.maxBufferedAmountBytes ?? 0);
      if (slow.closed || slow.ws.readyState === WebSocket.CLOSED) {
        slowClosed = true;
        break;
      }
    }
  }
  if (slow.ws.readyState === WebSocket.OPEN) slow.ws._socket.resume();
  for (let i = 0; i < 60; i += 1) {
    await sleep(100);
    const snapshot = await perfSnapshot();
    const hub = snapshot?.queues?.hub ?? {};
    slowMaxQueuedBytes = Math.max(slowMaxQueuedBytes, hub.outboundMaxQueuedBytes ?? 0);
    slowMaxQueuedFrames = Math.max(slowMaxQueuedFrames, hub.outboundMaxQueuedFrames ?? 0);
    if (slow.closed || slow.ws.readyState === WebSocket.CLOSED) {
      slowClosed = true;
      break;
    }
    if ((hub.outboundQueuedBytes ?? 0) === 0 && slowFrames > 0) {
      slowRecovered = true;
      break;
    }
  }
  await api('PATCH', '/preferences', { defaultModel: null });
  const slowConnection = {
    patchStatus: lastStatus,
    framesReceived: slowFrames,
    maxQueuedBytes: slowMaxQueuedBytes,
    maxQueuedFrames: slowMaxQueuedFrames,
    maxBufferedBytes: slowMaxBufferedBytes,
    closed: slowClosed,
    recovered: slowRecovered,
  };

  const assertions = {
    fanoutComplete: clients.every((client) => client.sessionsChanged >= broadcastsToSend),
    viewingOnlySeesGlobal: clients[clients.length - 1].sessionsChanged >= broadcastsToSend,
    changesAllOk: changes.okResponses === changes.requestsSent,
    changesCoalesced:
      changes.builds < changes.requestsSent && changes.coalesced > 0 && changes.builds <= changes.projectsCalls,
    slowBounded: slowMaxQueuedBytes <= 4 * 1024 * 1024 && slowMaxQueuedFrames <= 4096,
    slowDrainedOrClosed: slowClosed || slowRecovered,
  };

  const summary = {};
  const put = (metric, value) => {
    summary[metric] = { first: value, last: value, min: value, max: value, median: value, drift: 0 };
  };
  put('multiWindow.clients', clients.length);
  put('multiWindow.fanoutFramesPerBroadcast', fanout.framesPerBroadcast);
  put('multiWindow.fanoutBytesPerBroadcast', fanout.bytesPerBroadcast);
  put('multiWindow.changesRequests', changes.requestsSent);
  put('multiWindow.changesBuilds', changes.builds);
  put('multiWindow.changesProjectsCalls', changes.projectsCalls);
  put('multiWindow.changesCoalesced', changes.coalesced);
  put('multiWindow.changesBuildsRatio', changes.requestsSent > 0 ? changes.builds / changes.requestsSent : 0);
  put(
    'multiWindow.changesProjectsCallsRatio',
    changes.requestsSent > 0 ? changes.projectsCalls / changes.requestsSent : 0,
  );
  put('multiWindow.slowMaxQueuedBytes', slowConnection.maxQueuedBytes);
  put('multiWindow.slowMaxQueuedFrames', slowConnection.maxQueuedFrames);
  put('multiWindow.slowMaxBufferedBytes', slowConnection.maxBufferedBytes);
  put('multiWindow.slowClosed', slowClosed ? 1 : 0);
  put('multiWindow.slowRecovered', slowRecovered ? 1 : 0);

  report = {
    kind: 'perf-multi-window',
    version: 1,
    createdAt: new Date().toISOString(),
    durationMs: 0,
    environment: {
      ...gitInfo(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      windows: clients.length,
      indexStatus,
    },
    fanout,
    changes,
    slowConnection,
    assertions,
    summary,
  };

  if (check) {
    const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
    const { checkPerfBudgets } = await import('./perf-budget.mjs');
    const result = checkPerfBudgets('multiWindow', report, budgets, mode);
    const failedAssertions = Object.entries(assertions)
      .filter(([, ok]) => !ok)
      .map(([name]) => ({
        tier: 'assertion',
        metric: name,
        actual: false,
        allowed: true,
        kind: 'required',
      }));
    report.budgets = {
      mode,
      file: budgetFile,
      ...result,
      failures: [...result.failures, ...failedAssertions],
      pass: result.pass && failedAssertions.length === 0,
    };
    report.pass = report.budgets.pass;
  } else {
    report.pass = Object.values(assertions).every(Boolean);
  }

  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        out: outFile,
        fanout,
        changes,
        slowConnection,
        assertions,
        failures: report.budgets?.failures ?? [],
        pass: report.pass,
      },
      null,
      2,
    ),
  );
  if (!report.pass) process.exit(1);
} finally {
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  await sandbox.stop();
}
