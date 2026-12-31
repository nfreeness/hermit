/**
 * Public HTTP surface owned by the Supervisor.
 *
 * `/api/health` and `/api/server/stop` are answered directly with the legacy
 * shapes/auth semantics; every other path and allowed WebSocket upgrade is
 * forwarded to the API's internal socket.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PROTOCOL_EPOCH } from '@hermit/protocol';
import { errorBody } from '../http/errors.js';
import { checkApiRequestAccess, syncActiveTokenFromFile } from '../http/auth.js';
import type { ServerRuntime } from '../state/instance.js';
import { SHUTDOWN_HEADER } from '../state/instance.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import type { CountsSnapshot } from './health.js';
import { proxyHttpRequest } from './http-proxy.js';
import { handleStopRequest, queryRecord } from './stop.js';
import { proxyUpgrade } from './ws-proxy.js';

export interface PublicCounts {
  activeRuns: number;
  drainableRuns: number;
  activeTasks: number;
  activeTerminals: number;
}

export interface PublicServerLogger {
  logAlways(level: 'warn' | 'info', message: string, data?: Record<string, unknown>): void;
}

export interface PublicServerDeps {
  runtime: ServerRuntime;
  log: PublicServerLogger;
  getCounts: () => PublicCounts;
  /** Full health payload from the memory-only cache; falls back to the legacy shape. */
  getHealth?: () => Record<string, unknown>;
  /** Counts with provenance (TTL heartbeat cache) for stop decisions. */
  getCountsState?: () => CountsSnapshot;
  isDraining: () => boolean;
  isApiReady: () => boolean;
  getApiSocketPath: () => string | null;
  requestStop: (info: { confirmed: boolean; intent?: 'switch' }) => void;
  protocolV2?: boolean;
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...JSON_HEADERS,
    'content-length': Buffer.byteLength(payload),
    ...(res.getHeader(SHUTDOWN_HEADER) === '1' ? { [SHUTDOWN_HEADER]: '1' } : {}),
  });
  res.end(payload);
}

function healthBody(deps: PublicServerDeps): Record<string, unknown> {
  const runtime = deps.runtime;
  const counts = deps.getCounts();
  return {
    ok: true,
    app: 'hermit',
    version: runtime.version,
    buildId: runtime.buildId,
    ...(runtime.runtimeBuildKey ? { runtimeBuildKey: runtime.runtimeBuildKey } : {}),
    ...(runtime.runtimeBuiltAt ? { runtimeBuiltAt: runtime.runtimeBuiltAt } : {}),
    ...(runtime.runtimePlatform ? { runtimePlatform: runtime.runtimePlatform } : {}),
    ...(runtime.runtimeArch ? { runtimeArch: runtime.runtimeArch } : {}),
    ...(runtime.runtimeLauncher ? { runtimeLauncher: runtime.runtimeLauncher } : {}),
    pid: runtime.pid,
    pgid: runtime.pgid,
    port: runtime.port,
    host: runtime.host,
    bootId: runtime.bootId,
    startedAt: runtime.startedAt,
    owner: runtime.owner,
    logFile: runtime.logFile,
    tokenRequired: true,
    activeRuns: counts.activeRuns,
    drainableRuns: counts.drainableRuns,
    activeTasks: counts.activeTasks,
    activeTerminals: counts.activeTerminals,
    terminalDisabled: process.env.HERMIT_TERMINAL_DISABLED === '1',
    ...(deps.protocolV2 ? { protocolEpoch: PROTOCOL_EPOCH } : {}),
    serverTime: serverNow(),
    timeZone: SERVER_TIME_ZONE,
  };
}

function stopCountsState(deps: PublicServerDeps): CountsSnapshot {
  if (deps.getCountsState) return deps.getCountsState();
  const counts = deps.getCounts();
  return { countsKnown: true, counts: { ...counts, activeExports: [] } };
}

export function createPublicRequestHandler(
  deps: PublicServerDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const drainRefusal = (res: ServerResponse): void => {
    res.setHeader(SHUTDOWN_HEADER, '1');
    writeJson(res, 503, errorBody('server_draining', '服务正在关闭'));
  };

  const handleHealth = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    await syncActiveTokenFromFile();
    const access = await checkApiRequestAccess(req, 'GET', '/health', queryRecord(url));
    if (!access.ok) {
      writeJson(res, access.status, { error: access.error ?? 'unauthorized' });
      return;
    }
    if (deps.isDraining()) res.setHeader(SHUTDOWN_HEADER, '1');
    writeJson(res, 200, deps.getHealth ? deps.getHealth() : healthBody(deps));
  };

  const handleStop = (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> =>
    handleStopRequest(req, res, url, {
      runtime: { pid: deps.runtime.pid, bootId: deps.runtime.bootId ?? '' },
      log: deps.log,
      getCountsState: () => stopCountsState(deps),
      onStopRequested: deps.requestStop,
    });

  const handleForward = (req: IncomingMessage, res: ServerResponse): void => {
    const socketPath = deps.getApiSocketPath();
    if (!deps.isApiReady() || !socketPath) {
      req.resume();
      writeJson(res, 503, errorBody('server_unreachable', '服务暂时不可用'));
      return;
    }
    proxyHttpRequest(req, res, {
      socketPath,
      ...(req.socket.remoteAddress ? { peerAddress: req.socket.remoteAddress } : {}),
    });
  };

  return (req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      writeJson(res, 400, errorBody('request_malformed', '请求格式错误'));
      req.resume();
      return;
    }
    const method = req.method ?? 'GET';
    // Match the legacy Express non-strict routes: one optional trailing slash.
    const pathname = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
    const draining = deps.isDraining();

    if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
      void handleHealth(req, res, url).catch(() => {
        if (!res.headersSent) writeJson(res, 503, { error: 'access check unavailable' });
      });
      return;
    }
    if (draining) {
      req.resume();
      drainRefusal(res);
      return;
    }
    if (pathname === '/api/server/stop' && method === 'POST') {
      void handleStop(req, res, url).catch(() => {
        if (!res.headersSent) writeJson(res, 500, errorBody('internal_error', '服务内部错误'));
      });
      return;
    }
    handleForward(req, res);
  };
}

/** Attach `/ws` and `/ws/term` upgrade relaying to a public HTTP server. */
export function attachPublicUpgrade(server: Pick<import('node:http').Server, 'on'>, deps: PublicServerDeps): void {
  server.on('upgrade', (req, socket, head) => {
    const reject = (status: string): void => {
      try {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      } catch {
        /* ignore */
      }
      socket.destroy();
    };
    if (deps.isDraining()) {
      reject('503 Service Unavailable');
      return;
    }
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`).pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws' && pathname !== '/ws/term') {
      socket.destroy();
      return;
    }
    const socketPath = deps.getApiSocketPath();
    if (!deps.isApiReady() || !socketPath) {
      reject('503 Service Unavailable');
      return;
    }
    proxyUpgrade(req, socket, head, {
      socketPath,
      ...(req.socket.remoteAddress ? { peerAddress: req.socket.remoteAddress } : {}),
    });
  });
}
