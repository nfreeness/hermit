/**
 * Supervisor-direct `/api/server/stop`: local owner Bearer only, busy requires
 * explicit confirmation, only the `switch` intent is meaningful. The response
 * is sent before draining starts; the caller owns the actual shutdown order.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  checkApiRequestAccess,
  clientAddress,
  isLocalOwnerHeaderRequest,
  syncActiveTokenFromFile,
} from '../http/auth.js';
import { errorBody } from '../http/errors.js';
import { audit as defaultAudit } from '../state/audit.js';
import { SHUTDOWN_HEADER } from '../state/instance.js';
import type { CountsSnapshot } from './health.js';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export interface StopLogger {
  logAlways(level: 'warn' | 'info', message: string, data?: Record<string, unknown>): void;
}

export interface StopRequestDeps {
  runtime: { pid: number; bootId: string };
  log: StopLogger;
  getCountsState: () => CountsSnapshot;
  onStopRequested: (info: { confirmed: boolean; intent?: 'switch' }) => void;
  audit?: (event: string, detail?: Record<string, unknown>) => void;
}

export interface StopBody {
  confirm?: unknown;
  intent?: unknown;
}

interface StopError {
  status: number;
  code: string;
  error: string;
}

export function queryRecord(url: URL): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (!(key in query)) query[key] = value;
    else if (Array.isArray(query[key])) (query[key] as string[]).push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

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

export function readJsonBody(
  req: IncomingMessage,
  limitBytes = 2 * 1024 * 1024,
): Promise<{ body?: StopBody; error?: StopError }> {
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
  if (!contentType.startsWith('application/json')) {
    req.resume();
    return Promise.resolve({});
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: { body?: StopBody; error?: StopError }): void => {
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

function legacyCounts(counts: CountsSnapshot['counts']): {
  activeRuns: number;
  activeTasks: number;
  activeTerminals: number;
} {
  return {
    activeRuns: counts.activeRuns,
    activeTasks: counts.activeTasks,
    activeTerminals: counts.activeTerminals,
  };
}

export async function handleStopRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: StopRequestDeps,
): Promise<void> {
  const audit = deps.audit ?? defaultAudit;
  // A token rotation performed by the API process updates the token file; the
  // Supervisor must accept the current owner key immediately.
  await syncActiveTokenFromFile();
  const access = await checkApiRequestAccess(req, 'POST', '/server/stop', queryRecord(url));
  if (!access.ok) {
    const address = clientAddress(req) ?? null;
    audit('server.stop_rejected', { reason: access.error ?? 'unauthorized', address });
    deps.log.logAlways('warn', 'server_stop_rejected', {
      reason: access.error ?? 'unauthorized',
      result: 'rejected',
    });
    req.resume();
    writeJson(res, access.status, { error: access.error ?? 'unauthorized' });
    return;
  }
  if (!isLocalOwnerHeaderRequest(req)) {
    const address = clientAddress(req) ?? null;
    audit('server.stop_rejected', { reason: 'not_local_owner', address });
    deps.log.logAlways('warn', 'server_stop_rejected', {
      reason: 'not_local_owner',
      result: 'rejected',
    });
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
  const countsState = deps.getCountsState();
  const counts = legacyCounts(countsState.counts);
  const busy =
    counts.activeRuns > 0 ||
    counts.activeTasks > 0 ||
    counts.activeTerminals > 0 ||
    countsState.counts.activeExports.length > 0;
  const body = parsed.body;
  const confirm = body?.confirm === true;
  // Only the whitelisted `switch` intent is meaningful.
  const intent = body?.intent === 'switch' ? ('switch' as const) : undefined;
  if (busy && !confirm) {
    const address = clientAddress(req) ?? null;
    audit('server.stop_rejected', {
      reason: 'busy',
      actor: 'local_owner',
      address,
      ...counts,
      countsKnown: countsState.countsKnown,
    });
    deps.log.logAlways('warn', 'server_stop_rejected', {
      reason: 'busy',
      result: 'rejected',
      ...counts,
    });
    writeJson(
      res,
      409,
      errorBody('server_busy', '还有正在运行的任务，确认后才能停止服务', {
        ...counts,
        countsKnown: countsState.countsKnown,
      }),
    );
    return;
  }
  const address = clientAddress(req) ?? null;
  audit('server.stop_requested', {
    actor: 'local_owner',
    address,
    confirmed: confirm,
    ...(intent ? { intent } : {}),
    ...counts,
    countsKnown: countsState.countsKnown,
  });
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
    deps.onStopRequested({ confirmed: confirm, ...(intent ? { intent } : {}) });
  };
  res.once('finish', fire);
  res.once('close', fire);
}
