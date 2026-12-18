/**
 * Mobile weak-network / WebView budget benchmark (W5/W6).
 *
 * Uses the same built `web/` bundle and `MobileShell` as browsers and native
 * WebViews, driven by Playwright's mobile emulation (390x844, coarse pointer)
 * plus CDP network throttling. Measures:
 * - slow 3G first screen: load time, request count, transfer bytes;
 * - request merging on the first screen (list/changes calls);
 * - long-session DOM node and JS heap ceilings;
 * - offline -> online reconnect time and frame delivery.
 *
 *   pnpm perf:build
 *   pnpm perf:mobile --check --mode ci --out tmp/perf-mobile.json
 *
 * Native WebView process memory is not measurable from headless Chromium;
 * docs/PERF.md records the adb / Xcode Instruments steps for a device run.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { SESSION_IDS } from '../tests/e2e/corpus.ts';
import { argValue, flag, gitInfo, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';

const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-mobile.json')));
const budgetFile = path.resolve(
  repoRoot,
  argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')),
);
const mode = argValue('mode', 'ci');
const check = flag('check');

enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile });

let sandbox = null;
let browser = null;
let report = null;
let proxyServer = null;
const proxySockets = new Set();
try {
  // A tiny TCP proxy lets the benchmark drop the page's sockets to simulate a
  // real network loss; Playwright's offline flag alone keeps loopback sockets
  // open in Chromium. Its origin is allow-listed for the sandbox server so
  // browser POSTs (ws-ticket, unread) keep the normal same-origin checks.
  proxyServer = net.createServer((client) => {
    const upstream = net.connect(sandbox.port, '127.0.0.1');
    proxySockets.add(client);
    proxySockets.add(upstream);
    const close = () => {
      proxySockets.delete(client);
      proxySockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close);
    upstream.on('error', close);
    client.on('close', close);
    upstream.on('close', close);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;
  const pageBase = `http://127.0.0.1:${proxyPort}`;
  const dropConnections = () => {
    for (const socket of [...proxySockets]) socket.destroy();
    proxySockets.clear();
  };
  sandbox = await startPerfSandbox('mobile', {
    env: { HERMIT_ALLOWED_ORIGINS: pageBase },
  });
  const indexStatus = await sandbox.waitReady();

  browser = await chromium.launch({ headless: true, args: ['--enable-precise-memory-info'] });
  const context = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'UTC',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Runtime.enable');

  let tracking = false;
  let transferBytes = 0;
  let requestCount = 0;
  const requestPaths = [];
  cdp.on('Network.requestWillBeSent', (event) => {
    if (!tracking) return;
    if (event.type === 'WebSocket' || event.type === 'EventSource') return;
    const url = event.request?.url ?? '';
    if (!url.startsWith(pageBase)) return;
    requestCount += 1;
    try {
      requestPaths.push(new URL(url).pathname);
    } catch {
      /* ignore malformed URL */
    }
  });
  cdp.on('Network.loadingFinished', (event) => {
    if (!tracking) return;
    if (typeof event.encodedDataLength === 'number' && event.encodedDataLength > 0) {
      transferBytes += event.encodedDataLength;
    }
  });

  // Weak network: high latency + ~480 kbps down.
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 200,
    downloadThroughput: 60 * 1024,
    uploadThroughput: 20 * 1024,
    connectionType: 'cellular3g',
  });

  // Count WebSockets created by the page; used by the offline reconnect check.
  let wsCount = 0;
  let wsFrames = 0;
  page.on('websocket', (ws) => {
    wsCount += 1;
    ws.on('framereceived', () => {
      wsFrames += 1;
    });
  });

  tracking = true;
  const slowStart = Date.now();
  await page.goto(`${pageBase}/?token=${encodeURIComponent(sandbox.token)}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.locator('.mobile-tabbar').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.mobile-sessions-page .sidebar-page').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.session-row').first().waitFor({ state: 'visible', timeout: 60_000 });
  const slowLoadMs = Date.now() - slowStart;
  await sleep(300);
  tracking = false;
  const listRequests = requestPaths.filter((pathname) => pathname === '/api/sessions').length;
  const changesRequests = requestPaths.filter((pathname) => pathname === '/api/sessions/changes').length;
  const pathCounts = new Map();
  for (const pathname of requestPaths) pathCounts.set(pathname, (pathCounts.get(pathname) ?? 0) + 1);
  const duplicateApiRequests = [...pathCounts.entries()]
    .filter(([pathname, count]) => pathname.startsWith('/api/') && count > 1)
    .reduce((sum, [, count]) => sum + (count - 1), 0);
  const slowNetwork = {
    loadMs: slowLoadMs,
    requestCount,
    transferBytes,
    listRequests,
    changesRequests,
    duplicateApiRequests,
    webSockets: wsCount,
    apiRequestCounts: Object.fromEntries(
      [...pathCounts.entries()]
        .filter(([pathname]) => pathname.startsWith('/api/'))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };

  // Long-session DOM/heap on a normal network (the WebView layout ceiling).
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
    connectionType: 'none',
  });
  await page.goto(`${pageBase}/session/${SESSION_IDS.scroll}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  });
  await page.locator('.mobile-chat-page').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.composer-input').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.message-list').waitFor({ state: 'visible', timeout: 60_000 });
  await page.locator('.message-anchor').first().waitFor({ state: 'attached', timeout: 60_000 });
  await sleep(500);
  const domNodes = await page.evaluate(() => document.querySelectorAll('*').length);
  const longList = await page.locator('.message-list').evaluate((node) => ({
    rows: node.querySelectorAll('.message-anchor').length,
    hasMoreBefore: node.getAttribute('data-has-more-before') === 'true',
  }));
  const horizontalOverflow = await page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
  );
  const heap = await cdp.send('Runtime.getHeapUsage').catch(() => null);
  const heapBytes = Math.round(heap?.usedSize ?? 0);
  const longSession = {
    id: SESSION_IDS.scroll,
    domNodes,
    rows: longList.rows,
    hasMoreBefore: longList.hasMoreBefore,
    heapBytes,
    horizontalOverflow,
  };

  // Offline -> online: cut the TCP proxy connections (a real network loss),
  // restore the network and dispatch `online`; the socket must rebuild and
  // receive a frame.
  const wsBeforeOffline = wsCount;
  const framesBeforeOffline = wsFrames;
  await context.setOffline(true);
  dropConnections();
  await sleep(700);
  const reconnectStart = Date.now();
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  let reconnected = false;
  for (let i = 0; i < 150; i += 1) {
    if (wsCount > wsBeforeOffline && wsFrames > framesBeforeOffline) {
      reconnected = true;
      break;
    }
    await sleep(100);
  }
  const offlineRecoverMs = reconnected ? Date.now() - reconnectStart : 15_000;
  const stillMobileShell = await page
    .locator('.mobile-chat-page')
    .isVisible()
    .catch(() => false);
  const offline = {
    reconnected,
    recoverMs: offlineRecoverMs,
    newSockets: wsCount - wsBeforeOffline,
    framesAfter: wsFrames - framesBeforeOffline,
    shellVisible: stillMobileShell,
  };

  const assertions = {
    mobileShellVisible: stillMobileShell,
    noHorizontalOverflow: horizontalOverflow === 0,
    slowFirstScreenWithinBudget: slowLoadMs <= 30_000,
    noDuplicateApiRequests: duplicateApiRequests === 0,
    offlineReconnected: reconnected && offlineRecoverMs <= 12_000,
    noPageErrors: pageErrors.length === 0,
  };

  const summary = {};
  const put = (metric, value) => {
    summary[metric] = { first: value, last: value, min: value, max: value, median: value, drift: 0 };
  };
  put('mobile.slowLoadMs', slowNetwork.loadMs);
  put('mobile.slowTransferBytes', slowNetwork.transferBytes);
  put('mobile.slowRequestCount', slowNetwork.requestCount);
  put('mobile.listRequests', slowNetwork.listRequests);
  put('mobile.changesRequests', slowNetwork.changesRequests);
  put('mobile.duplicateApiRequests', slowNetwork.duplicateApiRequests);
  put('mobile.webSockets', slowNetwork.webSockets);
  put('mobile.phoneDomNodes', longSession.domNodes);
  put('mobile.phoneHeapBytes', longSession.heapBytes);
  put('mobile.offlineRecoverMs', offline.recoverMs);
  put('mobile.horizontalOverflow', horizontalOverflow);

  report = {
    kind: 'perf-mobile',
    version: 1,
    createdAt: new Date().toISOString(),
    durationMs: 0,
    environment: {
      ...gitInfo(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      chromium: browser.version(),
      viewport: '390x844',
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
      throttling: { latencyMs: 200, downloadBytesPerSecond: 60 * 1024, uploadBytesPerSecond: 20 * 1024 },
      indexStatus,
    },
    slowNetwork,
    longSession,
    offline,
    assertions,
    summary,
    pageErrors,
  };

  if (check) {
    const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
    const { checkPerfBudgets } = await import('./perf-budget.mjs');
    const result = checkPerfBudgets('mobile', report, budgets, mode);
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
        slowNetwork,
        longSession,
        offline,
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
  await browser?.close().catch(() => undefined);
  if (proxyServer) {
    for (const socket of proxySockets) socket.destroy();
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  await sandbox?.stop();
}
