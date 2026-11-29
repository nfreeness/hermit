import { Router } from 'express';
import { getPlanUsage } from './plan-usage.js';
import { sendError } from '../http/errors.js';

export function usageRouter(): Router {
  const router = Router();

  router.get('/usage/plan', async (req, res) => {
    // Account quota is per-user data; never let a browser or proxy reuse it.
    res.setHeader('Cache-Control', 'no-store');
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const snapshot = await getPlanUsage({ force });
      res.json(snapshot);
    } catch {
      // Probe failures already become a typed snapshot; this is only for an
      // unexpected failure, and must not hand the request a hang.
      sendError(res, 500, 'usage_unavailable', '加载订阅额度失败');
    }
  });

  return router;
}
