/**
 * One log line per failed API request, on the routes that carry a stable code
 * or fail on the server's side.
 *
 * A 404 for an unknown path or a plain 401 is routine and stays out: the
 * transcript, the WS hub and the run manager already log the interesting
 * rejection paths. What is left is exactly what an operator has to explain —
 * every 5xx, and every 4xx that named a reason the client translated.
 *
 * The response body is observed, not rewritten: the handler still sends it in
 * one call, and a request that succeeds is never touched.
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createLogger } from '../logging/index.js';

export function requestLogMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  const log = createLogger({ requestId: randomUUID() });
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
    if (status < 500 && !(status >= 400 && code)) return;
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    log[status >= 500 ? 'error' : 'warn'](status >= 500 ? 'http_error' : 'http_rejected', {
      method: req.method,
      path: req.path,
      status,
      code,
      durationMs: Math.round(durationMs),
    });
  });

  next();
}
