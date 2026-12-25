import { Router } from 'express';
import type {
  CostPeriodKind,
  CostPricingOverride,
  CostProviderRoute,
  CostSessionSort,
  CostSortOrder,
} from '@hermit/protocol';
import {
  CostSummaryUnavailableError,
  getCostStatus,
  getCostSummary,
  notifyPricingChanged,
  warmPricing,
} from './index.js';
import { pricingInfo, pricingOverrides, pricingRoutes, savePricingOverrides, savePricingRoutes } from './pricing.js';
import { SOURCES } from './sources/index.js';
import { sendJson } from '../http/send.js';
import { sendError } from '../http/errors.js';
import { SERVER_TIME_ZONE } from '../time.js';

const PERIODS: CostPeriodKind[] = ['today', 'yesterday', 'week', 'month', 'all', 'custom'];
const SESSION_SORTS: CostSessionSort[] = ['lastAt', 'messageCount', 'tokens', 'costUsd'];

/**
 * Where a day ends. The page uses the server's own zone; `utc` exists because
 * a provider's usage export (a client's CSV, for one) cuts days at UTC, and a
 * day column is only comparable with another one drawn on the same boundary.
 * Anything else is the server zone — a typo must not silently change the day.
 */
const TIME_ZONES: Record<string, string> = { local: SERVER_TIME_ZONE, utc: 'UTC' };

function readTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const alias = value.trim().toLowerCase();
  return Object.hasOwn(TIME_ZONES, alias) ? TIME_ZONES[alias] : undefined;
}

function readSessionSort(value: unknown): CostSessionSort | undefined {
  if (typeof value !== 'string') return undefined;
  return (SESSION_SORTS as string[]).includes(value) ? (value as CostSessionSort) : undefined;
}

function readSortOrder(value: unknown): CostSortOrder | undefined {
  if (value === 'asc' || value === 'desc') return value;
  return undefined;
}

const SOURCE_IDS = new Set(SOURCES.map((source) => source.id));

/**
 * The runtime filter. Absent or empty means every source; a repeated
 * parameter or an id no adapter registers is a bad request, not an empty
 * answer — a typo must not look like "this runtime has no usage".
 */
function readSource(value: unknown): { source?: string } | null {
  if (value === undefined) return {};
  if (typeof value !== 'string') return null;
  const source = value.trim();
  if (!source) return {};
  return SOURCE_IDS.has(source) ? { source } : null;
}

function readOverrides(value: unknown): CostPricingOverride[] {
  if (!Array.isArray(value)) return [];
  const overrides: CostPricingOverride[] = [];
  for (const raw of value.slice(0, 500)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<CostPricingOverride>;
    if (typeof item.model !== 'string' || !item.model.trim()) continue;
    const input = Number(item.inputPerMillion);
    const output = Number(item.outputPerMillion);
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    const provider =
      typeof item.provider === 'string' && item.provider.trim() ? item.provider.trim().slice(0, 100) : undefined;
    overrides.push({
      ...(provider ? { provider } : {}),
      model: item.model.trim().slice(0, 200),
      inputPerMillion: Math.max(0, input),
      outputPerMillion: Math.max(0, output),
      cacheReadPerMillion: Math.max(0, Number(item.cacheReadPerMillion) || Number(item.inputPerMillion) || 0),
      cacheWritePerMillion: Math.max(0, Number(item.cacheWritePerMillion) || Number(item.inputPerMillion) || 0),
    });
  }
  return overrides;
}

function readRoutes(value: unknown): CostProviderRoute[] {
  if (!Array.isArray(value)) return [];
  const routes: CostProviderRoute[] = [];
  for (const raw of value.slice(0, 200)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<CostProviderRoute>;
    if (typeof item.pattern !== 'string' || typeof item.provider !== 'string') continue;
    const pattern = item.pattern.trim().slice(0, 200);
    const provider = item.provider.trim().slice(0, 100);
    if (!pattern || !provider) continue;
    routes.push({ pattern, provider });
  }
  return routes;
}

export function costsRouter(): Router {
  const router = Router();

  router.get('/costs/summary', async (req, res) => {
    const raw = typeof req.query.period === 'string' ? req.query.period : 'today';
    const kind = (PERIODS as string[]).includes(raw) ? (raw as CostPeriodKind) : 'today';
    const customStart = typeof req.query.start === 'string' ? req.query.start : undefined;
    const customEnd = typeof req.query.end === 'string' ? req.query.end : undefined;
    const projectPath = typeof req.query.project === 'string' ? req.query.project : undefined;
    if (kind === 'custom' && (!customStart || !customEnd)) {
      return sendError(res, 400, 'costs_range_required', '自定义时段需要 start 和 end（YYYY-MM-DD）');
    }
    const source = readSource(req.query.source);
    if (source === null) {
      return sendError(res, 400, 'costs_source_invalid', '未知的费用来源');
    }
    const limit = Number(req.query.limit);
    const offset = Number(req.query.offset);
    warmPricing();
    try {
      const summary = await getCostSummary({
        kind,
        customStart,
        customEnd,
        projectPath,
        source: source.source,
        timeZone: readTimeZone(req.query.tz),
        force: req.query.force === '1',
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        ...(Number.isFinite(offset) && offset > 0 ? { offset } : {}),
        sessionSort: readSessionSort(req.query.sort),
        sessionOrder: readSortOrder(req.query.order),
      });
      await sendJson(req, res, summary);
    } catch (error) {
      if (error instanceof CostSummaryUnavailableError) {
        res.setHeader('Retry-After', '2');
        sendError(res, 503, 'costs_summary_unavailable', '费用摘要暂时不可用，请稍后重试');
        return;
      }
      sendError(res, 500, 'costs_unavailable', error instanceof Error ? error.message : '无法读取费用数据');
    }
  });

  router.get('/costs/status', async (req, res) => {
    try {
      await sendJson(req, res, await getCostStatus());
    } catch (error) {
      sendError(res, 500, 'costs_unavailable', error instanceof Error ? error.message : '无法读取费用索引状态');
    }
  });

  router.get('/costs/pricing', (_req, res) => {
    warmPricing();
    res.json({
      info: pricingInfo(),
      overrides: pricingOverrides(),
      routes: pricingRoutes(),
    });
  });

  router.put('/costs/pricing', (req, res) => {
    const body = req.body as { overrides?: unknown; routes?: unknown };
    const hasOverrides = body?.overrides !== undefined;
    const hasRoutes = body?.routes !== undefined;
    if (!hasOverrides && !hasRoutes) {
      return sendError(res, 400, 'costs_patch_required', '需要 overrides 或 routes');
    }
    if (hasOverrides && !Array.isArray(body.overrides)) {
      return sendError(res, 400, 'request_malformed', 'overrides 必须是数组');
    }
    if (hasRoutes && !Array.isArray(body.routes)) {
      return sendError(res, 400, 'request_malformed', 'routes 必须是数组');
    }
    if (hasOverrides) savePricingOverrides(readOverrides(body.overrides));
    if (hasRoutes) savePricingRoutes(readRoutes(body.routes));
    notifyPricingChanged();
    res.json({ ok: true, info: pricingInfo() });
  });

  return router;
}
