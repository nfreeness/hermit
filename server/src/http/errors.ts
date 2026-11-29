import type { Response } from 'express';
import type { ApiErrorBody, ServerErrorCode } from '@hermit/protocol';

/**
 * Error payload for a non-2xx response.
 *
 * `code` is the stable reason the web client translates; `error` stays the
 * Chinese fallback for logs, older clients and codes the client does not know.
 */
export function errorBody(code: ServerErrorCode, error: string, extra?: Record<string, unknown>): ApiErrorBody {
  return { ...extra, error, code };
}

export function sendError(
  res: Response,
  status: number,
  code: ServerErrorCode,
  error: string,
  extra?: Record<string, unknown>,
): void {
  res.status(status).json(errorBody(code, error, extra));
}
