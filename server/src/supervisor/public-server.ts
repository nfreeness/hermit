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
import { checkApiRequestAccess, isLocalOwnerHeaderRequest } from '../http/auth.js';
import type { ServerRuntime } from '../state/instance.js';
import { SHUTDOWN_HEADER } from '../state/instance.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import { proxyHttpRequest } from './http-proxy.js';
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

function queryRecord(url: URL): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (!(key in query)) query[key] = value;
    else if (Array.isArray(query[key])) (query[key] as string[]).push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

function stopCounts(counts: PublicCounts): { activeRuns: number; activeTasks: number; activeTerminals: number } {
  return {
    activeRuns: counts.activeRuns,
    activeTasks: counts.activeTasks,
    activeTerminals: counts.activeTerminals,
  };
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

interface StopBody {
  confirm?: unknown;
  intent?: unknown;
}

function readJsonBody(
  req: IncomingMessage,
  limitBytes = 2 * 1024 * 1024,
): Promise<{ body?: StopBody; error?: { status: number; code: string; error: string } }> {
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
  if (!contentType.startsWith('application/json')) {
    req.resume();
    return Promise.resolve({});
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: { body?: StopBody; error?: { status: number; code: string; error: string } }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limitBytes) {
        finish({ error: { status: 413, code: 'request_too_large', error: '请求体过大' } });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        finish({});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        finish({ error: { status: 400, code: 'request_malformed', error: '请求格式错误' } });
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        finish({ error: { status: 400, code: 'request_malformed', error: '请求格式错误' } });
        return;
      }
      finish({ body: parsed as StopBody });
    });
    req.on('error', () => {
      finish({ error: { status: 400, code: 'request_malformed', error: '请求格式错误' } });
    });
  });
}

export function createPublicRequestHandler(
  deps: PublicServerDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const drainRefusal = (res: ServerResponse): void => {
    writeJson(res, 503, errorBody('server_draining', '服务正在关闭'));
  };

  const handleHealth = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const access = await checkApiRequestAccess(req, 'GET', '/health', queryRecord(url));
    if (!access.ok) {
      writeJson(res, access.status, { error: access.error ?? 'unauthorized' });
      return;
    }
    if (deps.isDraining()) res.setHeader(SHUTDOWN_HEADER, '1');
    writeJson(res, 200, healthBody(deps));
  };

  const handleStop = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const access = await checkApiRequestAccess(req, 'POST', '/server/stop', queryRecord(url));
    if (!access.ok) {
      writeJson(res, access.status, { error: access.error ?? 'unauthorized' });
      req.resume();
      return;
    }
    if (!isLocalOwnerHeaderRequest(req)) {
      deps.log.logAlways('warn', 'server_stop_rejected', { reason: 'not_local_owner', result: 'rejected' });
      req.resume();
      writeJson(res, 403, errorBody('local_owner_required', '只有运行 Hermit 的本机主人可以停止服务'));
      return;
    }
    const parsed = await readJsonBody(req);
    if (parsed.error) {
      writeJson(
        res,
        parsed.error.status,
        errorBody(parsed.error.code as 'request_too_large' | 'request_malformed', parsed.error.error),
      );
      return;
    }
    const counts = stopCounts(deps.getCounts());
    const busy = counts.activeRuns > 0 || counts.activeTasks > 0 || counts.activeTerminals > 0;
    const body = parsed.body;
    const confirm = body?.confirm === true;
    // Only the whitelisted `switch` intent is meaningful.
    const intent = body?.intent === 'switch' ? ('switch' as const) : undefined;
    if (busy && !confirm) {
      deps.log.logAlways('warn', 'server_stop_rejected', { reason: 'busy', result: 'rejected', ...counts });
      writeJson(res, 409, errorBody('server_busy', '还有正在运行的任务，确认后才能停止服务', counts));
      return;
    }
    deps.log.logAlways('info', 'server_stop_requested', {
      reason: intent ?? 'api',
      ...counts,
      confirmed: confirm,
      ...(intent ? { intent } : {}),
    });
    const runtime = deps.runtime;
    writeJson(res, 200, { ok: true, stopping: true, pid: runtime.pid, bootId: runtime.bootId });
    let fired = false;
    const fire = (): void => {
      if (fired) return;
      fired = true;
      deps.requestStop({ confirmed: confirm, ...(intent ? { intent } : {}) });
    };
    res.once('finish', fire);
    res.once('close', fire);
  };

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
    const pathname = url.pathname;
    const draining = deps.isDraining();

    if (pathname === '/api/health' && method === 'GET') {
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
