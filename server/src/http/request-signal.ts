import type { Request, Response } from 'express';

/**
 * AbortSignal for a request's subprocess work: abort when the client
 * disconnects before the response is finished. Completed responses never
 * abort their already-finished work.
 */
export function requestSignal(_req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  res.on('finish', () => res.off('close', onClose));
  return controller.signal;
}
