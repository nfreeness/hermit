/**
 * A supervisor (desktop shell, dev server, test harness) reads the server's
 * console through a pipe. When it dies, the pipe's read end closes and the
 * next console write raises EPIPE. Unhandled, Node reports that as an
 * uncaughtException — and the handler's own `console.error` writes to the same
 * dead pipe, which raises EPIPE again, forever. The event loop stays busy in
 * that loop and shutdown's deadline never runs.
 *
 * Listen for write errors on the console streams and report the first one
 * once. Later errors are swallowed while the process shuts down, so the drain
 * can finish and the process exits instead of spinning.
 */
export interface StdioStream {
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
}

export function guardStdio(streams: readonly StdioStream[], onBroken: (error: NodeJS.ErrnoException) => void): void {
  let broken = false;
  for (const stream of streams) {
    stream.on('error', (error) => {
      if (broken) return;
      broken = true;
      onBroken(error);
    });
  }
}
