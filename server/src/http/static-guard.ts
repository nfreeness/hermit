import type { NextFunction, Request, Response } from 'express';
import { sourceAllowedForRequest } from './auth.js';

/**
 * The bundle itself is public, but a source the allow-list refuses should not
 * get the app shell either: the only thing behind it is a 403. Mounted before
 * the static handler and the `index.html` fallback, so neither is reachable.
 */
export function staticSourceGuard(req: Request, res: Response, next: NextFunction): void {
  if (sourceAllowedForRequest(req)) {
    next();
    return;
  }
  res.status(403).type('text/plain').send('Forbidden');
}
