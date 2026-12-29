export const CLI_EXIT = {
  OK: 0,
  FAILED: 1,
  MANUAL: 2,
  USAGE: 64,
  UNSUPPORTED: 65,
} as const;

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly reason?: string;
  details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    exitCode: number = CLI_EXIT.FAILED,
    options: { reason?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
    this.reason = options.reason;
    this.details = options.details;
  }
}

export function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
