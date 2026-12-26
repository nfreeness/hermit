/**
 * One log line per failed API request, on the routes that carry a stable code
 * or fail on the server's side, plus a debug line for every request.
 *
 * A 404 for an unknown path or a plain 401 is routine and stays out of the
 * failure lines: the transcript, the WS hub and the run manager already log the
 * interesting rejection paths. What is left is exactly what an operator has to
 * explain — every 5xx, and every 4xx that named a reason the client translated.
 *
 * The response body is observed, not rewritten: the handler still sends it in
 * one call, and a request that succeeds is never touched.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createLogger, type Logger } from '../logging/index.js';
import { identityOf } from './auth.js';

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_LOG_PATH = 200;

export type RequestLogMiddleware = (req: Request, res: Response, next: NextFunction) => void;

/** Who made the request: the authenticated device and a validated `X-Hermit-Client`, when present. */
export interface RequestActor {
  deviceId?: string;
  clientId?: string;
}

export function requestActor(req: Request): RequestActor {
  const identity = identityOf(req);
  if (!identity) return {};
  const header = req.headers['x-hermit-client'];
  const raw = Array.isArray(header) ? header[0] : header;
  const clientId = typeof raw === 'string' && CLIENT_ID_PATTERN.test(raw) ? raw : undefined;
  return { deviceId: identity.deviceId, ...(clientId ? { clientId } : {}) };
}

function authenticatedLog(base: Logger, req: Request): Logger {
  const actor = requestActor(req);
  if (!actor.deviceId) return base;
  const bindings: Record<string, unknown> = { deviceId: actor.deviceId };
  if (actor.clientId) bindings.clientId = actor.clientId;
  return base.child(bindings);
}

export function createRequestLogMiddleware(
  createLog: (bindings: Record<string, unknown>) => Logger = (bindings) => createLogger(bindings, 'http'),
): RequestLogMiddleware {
  return function requestLogMiddleware(req, res, next): void {
    const startedAt = process.hrtime.bigint();
    const base = createLog({ requestId: randomUUID() });
    const requestPath = `${req.baseUrl}${req.path}`.slice(0, MAX_LOG_PATH);
    let code: string | undefined;

    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (body && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string') {
        code = (body as { code: string }).code;
      }
      return originalJson(body);
    }) as Response['json'];

    res.on('finish', () => {
      const status = res.statusCode;
      const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1_000_000);
      const log = authenticatedLog(base, req);
      log.debug('http_request', { method: req.method, path: requestPath, status, durationMs });
      if (status < 500 && !(status >= 400 && code)) return;
      log[status >= 500 ? 'error' : 'warn'](status >= 500 ? 'http_error' : 'http_rejected', {
        method: req.method,
        path: requestPath,
        status,
        code,
        durationMs,
      });
    });

    next();
  };
}

export const requestLogMiddleware = createRequestLogMiddleware();
