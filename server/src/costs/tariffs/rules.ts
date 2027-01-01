/**
 * Peak-hour rules derived from each vendor's pricing page.
 *
 * models.dev lists the off-peak price for DeepSeek's own API, OpenCode Go and
 * Ollama Cloud, and omits the multiplier. A call in their peak hours costs
 * `factor` times the listed price. OpenCode Zen lists one flat (higher) rate,
 * and a reseller's price is its own, so neither gets a rule.
 */
import type { PeakBasis, PeakRule, TariffRule } from './types.js';

const WEEKDAY_PEAK: PeakRule = {
  id: 'weekdays',
  factor: 2,
  // 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday.
  windows: [
    { startHour: 1, endHour: 4 },
    { startHour: 6, endHour: 10 },
  ],
  holidays: false,
};

const DEEPSEEK_PEAK: PeakRule = {
  ...WEEKDAY_PEAK,
  id: 'deepseek',
  holidays: true,
};

const OLLAMA_PEAK: PeakRule = {
  id: 'ollama',
  factor: 2,
  windows: [{ startHour: 12, endHour: 18 }],
  holidays: false,
};

export const TARIFF_RULES: TariffRule[] = [
  {
    id: 'deepseek',
    providers: ['deepseek'],
    models: null,
    peak: DEEPSEEK_PEAK,
  },
  {
    id: 'commandcode',
    providers: ['commandcode', 'commandcode-plan'],
    models: [
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-fast',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'deepseek-v4-pro',
    ],
    peak: WEEKDAY_PEAK,
  },
  {
    id: 'opencode-go',
    providers: ['opencode-go'],
    models: ['deepseek-v4.1-flash', 'deepseek-v4-pro'],
    peak: WEEKDAY_PEAK,
  },
  {
    id: 'ollama-cloud',
    providers: ['ollama-cloud'],
    models: ['deepseek-v4.1-flash', 'deepseek-v4-pro'],
    tagged: true,
    peak: OLLAMA_PEAK,
  },
];

/** providers whose listed price is the off-peak half, per TARIFF_RULES. */
const OFF_PEAK_PROVIDERS = new Set(TARIFF_RULES.filter((rule) => rule.peak).flatMap((rule) => rule.providers));

export function peakBasisFor(provider: string): PeakBasis {
  return OFF_PEAK_PROVIDERS.has(provider) ? 'off-peak' : 'flat';
}

/** The rule that bills this provider's model by the hour, if any. */
export function peakRuleFor(provider: string | null, model: string): PeakRule | null {
  if (!provider) return null;
  const lower = model.toLowerCase();
  const bare = lower.slice(lower.lastIndexOf('/') + 1);
  for (const rule of TARIFF_RULES) {
    if (!rule.providers.includes(provider)) continue;
    if (rule.models === null) return rule.peak;
    if (rule.models.includes(bare)) return rule.peak;
    if (rule.tagged) {
      const colon = bare.indexOf(':');
      if (colon > 0 && rule.models.includes(bare.slice(0, colon))) return rule.peak;
    }
  }
  return null;
}

/**
 * China's public holidays, from the State Council's annual notices. A weekend
 * inside a break is a day off already; a weekend worked in exchange stays a
 * weekend for DeepSeek, whose peak is Monday to Friday.
 *
 * This table needs a year added each November. `tests` asserts the current
 * year is present; an absent year counts no holiday, which charges every
 * weekday at the peak rate (the most a call could have cost).
 */
export const CN_HOLIDAYS: Record<number, readonly string[]> = {
  2026: [
    '01-01',
    '01-02',
    '01-03',
    '02-15',
    '02-16',
    '02-17',
    '02-18',
    '02-19',
    '02-20',
    '02-21',
    '02-22',
    '02-23',
    '04-04',
    '04-05',
    '04-06',
    '05-01',
    '05-02',
    '05-03',
    '05-04',
    '05-05',
    '06-19',
    '06-20',
    '06-21',
    '09-25',
    '09-26',
    '09-27',
    '10-01',
    '10-02',
    '10-03',
    '10-04',
    '10-05',
    '10-06',
    '10-07',
  ],
  2027: [
    '01-01',
    '01-02',
    '01-03',
    '02-05',
    '02-06',
    '02-07',
    '02-08',
    '02-09',
    '02-10',
    '02-11',
    '02-12',
    '02-13',
    '04-03',
    '04-04',
    '04-05',
    '05-01',
    '05-02',
    '05-03',
    '05-04',
    '05-05',
    '06-09',
    '09-15',
    '10-01',
    '10-02',
    '10-03',
    '10-04',
    '10-05',
    '10-06',
    '10-07',
  ],
};

export function holidayYears(): number[] {
  return Object.keys(CN_HOLIDAYS)
    .map(Number)
    .sort((a, b) => a - b);
}

/** The date in China (UTC+8, fixed), independent of the host's zone database. */
export function isCnHoliday(atMs: number): boolean {
  const china = new Date(atMs + 8 * 3_600_000);
  const year = china.getUTCFullYear();
  const month = String(china.getUTCMonth() + 1).padStart(2, '0');
  const day = String(china.getUTCDate()).padStart(2, '0');
  return CN_HOLIDAYS[year]?.includes(`${month}-${day}`) ?? false;
}

export function isPeak(rule: PeakRule, atMs: number | undefined): boolean {
  if (!Number.isFinite(atMs)) return false;
  const at = new Date(atMs as number);
  const weekday = at.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const hour = at.getUTCHours();
  if (!rule.windows.some((window) => hour >= window.startHour && hour < window.endHour)) {
    return false;
  }
  if (rule.holidays && isCnHoliday(atMs as number)) return false;
  return true;
}

/**
 * Share of a time span that falls in peak windows, for aggregated tokens that
 * have no per-call timestamps (a cost-state total). Buckets walk hour borders
 * so a span crossing a peak boundary is charged in proportion.
 */
export function peakShare(rule: PeakRule, fromMs: number, toMs: number): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  if (toMs <= fromMs) return isPeak(rule, fromMs) ? 1 : 0;
  let peak = 0;
  let cursor = fromMs;
  while (cursor < toMs) {
    const hourEnd = Math.floor(cursor / 3_600_000) * 3_600_000 + 3_600_000;
    const end = Math.min(hourEnd, toMs);
    if (isPeak(rule, cursor)) peak += end - cursor;
    cursor = end;
  }
  return peak / (toMs - fromMs);
}
