import type { ServerErrorCode } from '@hermit/protocol';

/**
 * An error whose reason the client can translate. Thrown by code paths that
 * answer with `{ error, code }`; HTTP handlers forward `code` when they catch
 * one, and otherwise keep their own fallback code.
 */
export class CodedError extends Error {
  readonly code: ServerErrorCode;

  constructor(code: ServerErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** A throwable's text, for logs and error responses that must stay strings. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
