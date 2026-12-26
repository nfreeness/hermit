import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import type { Item, RunResyncPayload, RunResyncServerFrame, RunSnapshot, ServerMsg } from '@hermit/protocol';
import { SESSION_IDS } from './corpus';
import { readToken } from './token';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const STARTED_AT = '2026-12-20T00:00:00.000Z';
const CWD = process.cwd();

interface ResyncRequest {
  runId: string;
  resyncId: string;
}

interface PendingReply {
  request: ResyncRequest;
  send: (message: ServerMsg) => void;
}

interface SocketMock {
  /** Actual page sockets opened for this mock; a stable connection stays at 1. */
  connections: number;
  /** Frames the page sent, parsed when possible. */
  sent: Array<Record<string, unknown>>;
  /** Client-initiated resync requests in wire order. */
  requests: ResyncRequest[];
  /** Requests whose response has not been released yet. */
  pending: PendingReply[];
  /** Requests considered in flight on the current connection. */
  inFlight: number;
  maxInFlight: number;
  cancels: string[];
  /** Send a complete resync payload for one held request. */
  reply(index: number, run: RunSnapshot, items: Item[]): void;
  /** Send one logical server message split into frame_chunk frames. */
  sendChunked(message: ServerMsg, chunkChars?: number): void;
  /** Send a raw wire payload to the page. */
  sendWire(payload: string): void;
  /** Drop the current page socket so the next attempt reconnects. */
  close(): void;
}

type HelloMessage = Extract<ServerMsg, { type: 'hello' }>;

interface MockOptions {
  /** Runs appended to every real server hello before the page sees it. */
  helloRuns?: RunSnapshot[];
  /** Observe and optionally answer client_state frames before forwarding. */
  onClientState?: (
    message: { type: 'client_state'; sessionId?: string | null },
    send: (message: ServerMsg) => void,
  ) => void;
  /** Split resync replies into frame_chunk frames. */
  chunkResync?: boolean;
}

function userItem(id: string, text: string): Extract<Item, { kind: 'user' }> {
  return { kind: 'user', id, text, timestamp: STARTED_AT };
}

function liveSnapshot(runId: string, sessionId: string, tailText: string, seq = 1): RunSnapshot {
  return {
    runId,
    sessionId,
    cwd: CWD,
    startedAt: STARTED_AT,
    status: 'running',
    events: [
      {
        type: 'user_item',
        runId,
        item: userItem(`tail-${runId}`, tailText),
      },
    ],
    seq,
    truncated: true,
  };
}

function fullSnapshot(runId: string, sessionId: string, seq: number): RunSnapshot {
  return {
    runId,
    sessionId,
    cwd: CWD,
    startedAt: STARTED_AT,
    status: 'running',
    events: [],
    seq,
  };
}

function resyncFrames(resyncId: string, run: RunSnapshot, items: Item[], chunkBytes = 1024): RunResyncServerFrame[] {
  const payload: RunResyncPayload = { version: 1, run, items };
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const totalBytes = raw.length;
  const totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkBytes);
  const frames: RunResyncServerFrame[] = [
    {
      type: 'run_resync_start',
      resyncId,
      runId: run.runId,
      sessionId: run.sessionId,
      seq: run.seq,
      totalBytes,
      totalChunks,
      sha256,
      chunkBytes,
    },
  ];
  for (let index = 0; index < totalChunks; index += 1) {
    frames.push({
      type: 'run_resync_chunk',
      resyncId,
      runId: run.runId,
      index,
      data: raw.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64'),
    });
  }
  frames.push({
    type: 'run_resync_commit',
    resyncId,
    runId: run.runId,
    seq: run.seq,
    totalBytes,
    totalChunks,
    sha256,
  });
  return frames;
}

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function installSocketMock(page: Page, options: MockOptions = {}): Promise<SocketMock> {
  let rawSend: ((payload: string) => void) | null = null;
  let rawClose: (() => void) | null = null;
  let chunkCounter = 0;
  const mock: SocketMock = {
    connections: 0,
    sent: [],
    requests: [],
    pending: [],
    inFlight: 0,
    maxInFlight: 0,
    cancels: [],
    reply(index, run, items) {
      const entry = mock.pending[index];
      if (!entry) throw new Error(`no held resync request at index ${index}`);
      mock.pending.splice(index, 1);
      mock.inFlight = Math.max(0, mock.inFlight - 1);
      for (const frame of resyncFrames(entry.request.resyncId, run, items)) {
        if (options.chunkResync) mock.sendChunked(frame);
        else entry.send(frame);
      }
    },
    sendChunked(message, chunkChars = 96) {
      if (!rawSend) throw new Error('socket mock is not connected');
      const payload = JSON.stringify(message);
      chunkCounter += 1;
      const id = `e2e-${chunkCounter}`;
      const count = Math.max(1, Math.ceil(payload.length / chunkChars));
      for (let index = 0; index < count; index += 1) {
        rawSend(
          JSON.stringify({
            type: 'frame_chunk',
            id,
            index,
            count,
            data: payload.slice(index * chunkChars, (index + 1) * chunkChars),
          }),
        );
      }
    },
    sendWire(payload) {
      if (!rawSend) throw new Error('socket mock is not connected');
      rawSend(payload);
    },
    close() {
      if (!rawClose) throw new Error('socket mock is not connected');
      rawClose();
    },
  };
  const helloRuns = options.helloRuns ?? [];
  await page.routeWebSocket(/\/ws\?ticket=/, (ws) => {
    mock.connections += 1;
    rawSend = (payload) => ws.send(payload);
    rawClose = () => ws.close();
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed) {
        mock.sent.push(parsed);
        if (parsed.type === 'run_resync') {
          const request: ResyncRequest = {
            runId: String(parsed.runId),
            resyncId: String(parsed.resyncId ?? ''),
          };
          mock.requests.push(request);
          mock.inFlight += 1;
          mock.maxInFlight = Math.max(mock.maxInFlight, mock.inFlight);
          mock.pending.push({
            request,
            send: (outgoing) => ws.send(JSON.stringify(outgoing)),
          });
          return;
        }
        if (parsed.type === 'run_resync_cancel') {
          mock.cancels.push(String(parsed.resyncId ?? ''));
          mock.inFlight = Math.max(0, mock.inFlight - 1);
          return;
        }
        if (parsed.type === 'client_state') {
          options.onClientState?.(parsed as { type: 'client_state'; sessionId?: string | null }, (outgoing) =>
            ws.send(JSON.stringify(outgoing)),
          );
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'hello') {
        const hello = parsed as unknown as HelloMessage;
        hello.runs = [...hello.runs, ...helloRuns];
        ws.send(JSON.stringify(hello));
        return;
      }
      ws.send(message);
    });
  });
  return mock;
}

async function expandHermit(page: Page): Promise<void> {
  const project = page.locator('.project-row', { hasText: 'Hermit' });
  await expect(project).toBeVisible();
  if ((await project.locator('.project-toggle').getAttribute('aria-expanded')) !== 'true') {
    await project.locator('.project-toggle').click();
  }
  for (let round = 0; round < 5; round += 1) {
    const buttons = page.locator('.session-show-all');
    let clicked = false;
    for (const button of await buttons.all()) {
      if (await button.isVisible().catch(() => false)) {
        await button.click();
        clicked = true;
      }
    }
    if (!clicked) break;
  }
}

test('a truncated hello stays connected and resyncs the viewed session within two in-flight requests', async ({
  page,
}) => {
  const viewed = SESSION_IDS.short;
  const other = SESSION_IDS.nav;
  const helloRuns = [
    liveSnapshot('run-a', viewed, 'hello 尾部 run-a'),
    liveSnapshot('run-b', viewed, 'hello 尾部 run-b'),
    liveSnapshot('run-c', viewed, 'hello 尾部 run-c'),
    liveSnapshot('run-other', other, 'hello 尾部 run-other'),
  ];
  const mock = await installSocketMock(page, { helloRuns });

  await page.goto(`/session/${viewed}${TOKEN_QUERY}`);
  await expect(page.locator('.composer-plus')).toBeEnabled();
  await expect.poll(() => mock.requests.length).toBe(2);

  // Three runs belong to the viewed session; the fourth belongs to another
  // conversation and must not be fetched by this window's hello catch-up.
  expect(mock.requests.map((request) => request.runId)).toEqual(['run-a', 'run-b']);
  expect(mock.requests.some((request) => request.runId === 'run-other')).toBe(false);
  expect(mock.maxInFlight).toBe(2);
  expect(mock.connections).toBe(1);
  // Hold the first two answers: the queued third run must wait for a slot.
  await page.waitForTimeout(300);
  expect(mock.requests).toHaveLength(2);
  expect(mock.maxInFlight).toBe(2);
  await expect(page.locator('.composer-plus')).toBeEnabled();

  mock.reply(0, fullSnapshot('run-a', viewed, 2), [userItem('full-a', '完整同步内容 run-a')]);
  await expect.poll(() => mock.requests.length).toBe(3);
  expect(mock.requests[2]?.runId).toBe('run-c');
  expect(mock.maxInFlight).toBe(2);
  expect(mock.inFlight).toBe(2);

  mock.reply(0, fullSnapshot('run-b', viewed, 2), [userItem('full-b', '完整同步内容 run-b')]);
  mock.reply(0, fullSnapshot('run-c', viewed, 2), [userItem('full-c', '完整同步内容 run-c')]);
  await expect(page.getByText('完整同步内容 run-c')).toBeVisible();
  await expect.poll(() => mock.inFlight).toBe(0);
  await page.waitForTimeout(300);
  expect(mock.connections).toBe(1);
  expect(mock.cancels).toEqual([]);
  await expect(page.locator('.composer-plus')).toBeEnabled();
});

test('switching conversations asks for the bounded run_snapshot target via resync', async ({ page }) => {
  const initial = SESSION_IDS.short;
  const target = SESSION_IDS.nav;
  const targetRun = liveSnapshot('run-nav', target, '切换尾部 run-nav');
  let sentSnapshot = false;
  const mock = await installSocketMock(page, {
    helloRuns: [targetRun],
    onClientState: (message, send) => {
      if (sentSnapshot || message.sessionId !== target) return;
      sentSnapshot = true;
      send({
        type: 'run_snapshot',
        runs: [liveSnapshot('run-nav', target, '切换尾部 run-nav')],
      });
    },
  });

  await page.goto(`/session/${initial}${TOKEN_QUERY}`);
  await expect(page.locator('.composer-plus')).toBeEnabled();
  // The hello run belongs to the other conversation, so the initial page
  // leaves it alone until the reader switches there.
  await page.waitForTimeout(300);
  expect(mock.requests).toEqual([]);

  await expandHermit(page);
  await page.locator(`.session-row[data-session-id="${target}"]`).click();
  await expect(page).toHaveURL(new RegExp(target));
  await expect.poll(() => mock.requests.length).toBe(1);
  expect(mock.requests[0]?.runId).toBe('run-nav');

  mock.reply(0, fullSnapshot('run-nav', target, 2), [userItem('full-nav', '切换后同步的完整内容')]);
  await expect(page.getByText('切换后同步的完整内容')).toBeVisible();
  expect(mock.connections).toBe(1);
});

test('chunked server frames are reassembled while invalid chunks are dropped without reconnect', async ({ page }) => {
  const viewed = SESSION_IDS.short;
  const mock = await installSocketMock(page, {
    helloRuns: [liveSnapshot('run-chunk', viewed, 'hello 尾部 run-chunk')],
    chunkResync: true,
  });
  await page.goto(`/session/${viewed}${TOKEN_QUERY}`);
  await expect(page.locator('.composer-plus')).toBeEnabled();
  await expect.poll(() => mock.requests.length).toBe(1);

  // Malformed and out-of-order frames must be discarded without breaking the connection.
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 'bad', index: 0, count: 2, data: '{"type":' }));
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 'bad', index: 3, count: 2, data: 'x' }));
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 7, index: 0, count: 1, data: 'x' }));
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 'partial', index: 0, count: 2, data: '{"type":' }));
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 'other', index: 0, count: 2, data: '{"type":"po' }));
  mock.sendWire(JSON.stringify({ type: 'frame_chunk', id: 'other', index: 1, count: 2, data: 'ng"}' }));

  mock.reply(0, fullSnapshot('run-chunk', viewed, 2), [userItem('full-chunk', '分片重组后的内容')]);
  await expect(page.getByText('分片重组后的内容')).toBeVisible();
  expect(mock.connections).toBe(1);
  await expect(page.locator('.composer-plus')).toBeEnabled();
});

test('an active run resyncs during hello on reconnect and converges before UI reports', async ({ page }) => {
  const viewed = SESSION_IDS.short;
  const mock = await installSocketMock(page, {
    helloRuns: [liveSnapshot('run-reconnect', viewed, '断线前尾部')],
  });
  await page.goto(`/session/${viewed}${TOKEN_QUERY}`);
  await expect(page.locator('.composer-plus')).toBeEnabled();
  await expect.poll(() => mock.requests.length).toBe(1);
  mock.reply(0, fullSnapshot('run-reconnect', viewed, 2), [userItem('before', '断线前内容')]);
  await expect(page.getByText('断线前内容')).toBeVisible();

  mock.sent.length = 0;
  mock.close();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => mock.connections, { timeout: 8_000 }).toBe(2);
  await expect.poll(() => mock.requests.length, { timeout: 8_000 }).toBe(2);
  // `client_state` is an action-layer report that unlocks only after React
  // commits the hello snapshot; wait for it before reading wire order.
  await expect.poll(() => mock.sent.some((frame) => frame.type === 'client_state'), { timeout: 8_000 }).toBe(true);
  const types = mock.sent.map((frame) => String(frame.type));
  const resyncIndex = types.indexOf('run_resync');
  expect(resyncIndex).toBeGreaterThanOrEqual(0);
  expect(resyncIndex).toBeLessThan(types.indexOf('client_state'));

  mock.reply(0, fullSnapshot('run-reconnect', viewed, 3), [userItem('after', '重连后同步内容')]);
  await expect(page.getByText('重连后同步内容')).toBeVisible();
  expect(mock.connections).toBe(2);
});

test('two windows request their own viewed session runs independently', async ({ context }) => {
  const firstSession = SESSION_IDS.short;
  const secondSession = SESSION_IDS.nav;
  const first = await context.newPage();
  const second = await context.newPage();
  const firstMock = await installSocketMock(first, {
    helloRuns: [
      liveSnapshot('run-short', firstSession, 'hello 尾部 run-short'),
      liveSnapshot('run-nav', secondSession, 'hello 尾部 run-nav'),
    ],
  });
  const secondMock = await installSocketMock(second, {
    helloRuns: [
      liveSnapshot('run-short', firstSession, 'hello 尾部 run-short'),
      liveSnapshot('run-nav', secondSession, 'hello 尾部 run-nav'),
    ],
  });

  await first.goto(`/session/${firstSession}${TOKEN_QUERY}`);
  await second.goto(`/session/${secondSession}${TOKEN_QUERY}`);
  await expect.poll(() => firstMock.requests.length).toBe(1);
  await expect.poll(() => secondMock.requests.length).toBe(1);
  expect(firstMock.requests.map((request) => request.runId)).toEqual(['run-short']);
  expect(secondMock.requests.map((request) => request.runId)).toEqual(['run-nav']);

  firstMock.reply(0, fullSnapshot('run-short', firstSession, 2), [userItem('full-short', '窗口一同步完成')]);
  secondMock.reply(0, fullSnapshot('run-nav', secondSession, 2), [userItem('full-nav', '窗口二同步完成')]);
  await expect(first.getByText('窗口一同步完成')).toBeVisible();
  await expect(second.getByText('窗口二同步完成')).toBeVisible();
  expect(firstMock.connections).toBe(1);
  expect(secondMock.connections).toBe(1);
});
