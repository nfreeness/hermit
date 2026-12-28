import type { RequestHandler } from 'express';
import { SHUTDOWN_HEADER } from '../state/instance.js';
import { attachIdentity, checkHttpAccess, checkPairAccess } from './auth.js';

/**
 * The `/api` gate: drain refusal, pre-auth pairing helpers, source/Origin/token
 * admission and the shutdown header. Extracted from the server entry so route
 * tests exercise the same middleware the process uses.
 */
export function createApiGate(options: { isDraining: () => boolean }): RequestHandler {
  return (req, res, next) => {
    const draining = options.isDraining();
    // Health stays readable so a peer can tell "draining Hermit" from "a stranger
    // took the port": the desktop shell waits for us instead of adopting or
    // sweeping, and a second server refuses to start. Everything that could
    // create work is refused. The token is still required.
    if (draining && req.path !== '/health') {
      res.status(503).json({ error: '服务正在关闭', code: 'server_draining' });
      return;
    }
    // The one route that must work before a key exists. It still passes the
    // source allow-list and the Origin check, and it is the only path exempted:
    // an exact method + path match, not a prefix.
    if (req.method === 'POST' && req.path === '/pair') {
      const pairAccess = checkPairAccess(req);
      if (!pairAccess.ok) {
        res.status(pairAccess.status).json({ error: pairAccess.error ?? 'forbidden' });
        return;
      }
      next();
      return;
    }
    // The token gate asks this before it holds a key, to tell "a browser on the
    // owner's machine" from "another device". It exposes only that boolean and
    // passes the same source/origin checks as pairing.
    if (req.method === 'GET' && req.path === '/local') {
      const localAccess = checkPairAccess(req);
      if (!localAccess.ok) {
        res.status(localAccess.status).json({ error: localAccess.error ?? 'forbidden' });
        return;
      }
      next();
      return;
    }
    // Express 4 does not catch rejected async middleware: own the failure and
    // fail closed with 503 rather than leaving the request hanging.
    void checkHttpAccess(req).then(
      (access) => {
        if (!access.ok) {
          res.status(access.status).json({ error: access.error ?? 'unauthorized' });
          return;
        }
        // Carry the key's identity to the route (the ticket mint needs to know
        // which device the short-lived credential will speak for).
        attachIdentity(req, access.identity);
        if (draining) res.setHeader(SHUTDOWN_HEADER, '1');
        next();
      },
      (error: unknown) => {
        console.error('[server] access check failed', error);
        if (!res.headersSent) res.status(503).json({ error: 'access check unavailable' });
      },
    );
  };
}
