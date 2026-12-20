/** All date/time rendering, in the server's zone. See `state/serverClock.ts`. */
import { t } from '@lingui/core/macro';
import { getLocale } from '../i18n/core.ts';
import { serverNowMs, serverTimeZone } from '../state/serverClock.ts';

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();
const dayFormatters = new Map<string, Intl.DateTimeFormat>();

function relativeFormatter(locale: string): Intl.RelativeTimeFormat {
  let value = relativeFormatters.get(locale);
  if (value) return value;
  value = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  relativeFormatters.set(locale, value);
  return value;
}

function dayFormatter(locale: string, timeZone: string, sameYear: boolean): Intl.DateTimeFormat {
  const key = `${locale}|${timeZone}|${sameYear ? 'same-year' : 'other-year'}`;
  let value = dayFormatters.get(key);
  if (value) return value;
  value = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }),
  });
  dayFormatters.set(key, value);
  return value;
}

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (value) return value;
  value = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatters.set(timeZone, value);
  return value;
}

function zonedParts(value: Date | number | string, timeZone = serverTimeZone()): ZonedParts {
  const date = value instanceof Date ? value : new Date(value);
  const parts = partsFormatter(timeZone).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((item) => item.type === type)?.value;
    return part ? Number(part) : 0;
  };
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
}

/** True for a real calendar day written as `YYYY-MM-DD`. */
export function isDayKey(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Today in the server's zone, as `YYYY-MM-DD`. */
export function todayKey(): string {
  const parts = zonedParts(serverNowMs());
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** `22:09` today, `10月26日 22:09` this year, `2025年10月26日 22:09` before. */
export function formatMessageTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const zone = serverTimeZone();
  const parts = zonedParts(date, zone);
  const now = zonedParts(serverNowMs(), zone);
  const pad = (input: number) => String(input).padStart(2, '0');
  const clock = `${pad(parts.hour)}:${pad(parts.minute)}`;
  if (parts.year === now.year && parts.month === now.month && parts.day === now.day) {
    return clock;
  }
  const locale = getLocale();
  const sameYear = parts.year === now.year;
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    ...(sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' }),
  }).format(date);
  return locale.startsWith('en') ? `${day}, ${clock}` : `${day} ${clock}`;
}

/**
 * Coarsest useful unit since a timestamp, against the server clock: a phone
 * whose clock is off would otherwise report "3 小时前" for a row the server
 * just updated.
 */
export function formatRelativeTime(value: string, nowMs = serverNowMs()): string {
  const diff = nowMs - Date.parse(value);
  if (!Number.isFinite(diff) || diff < 0) return t`刚刚`;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t`刚刚`;
  if (minutes < 60) return t`${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t`${hours} 小时前`;
  return t`${Math.floor(hours / 24)} 天前`;
}

/**
 * The phone session list's right-hand time column: `08:12` today,
 * `昨天 08:12` yesterday, `11月9日` earlier this year, and `2024年11月9日`
 * across a year boundary. The date is always kept whole; the title yields.
 */
export function formatSessionListTime(value: string | null | undefined, nowMs = serverNowMs()): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const zone = serverTimeZone();
  const parts = zonedParts(date, zone);
  const now = zonedParts(nowMs, zone);
  const pad = (input: number) => String(input).padStart(2, '0');
  const clock = `${pad(parts.hour)}:${pad(parts.minute)}`;
  const day = Date.UTC(parts.year, parts.month - 1, parts.day);
  const today = Date.UTC(now.year, now.month - 1, now.day);
  if (day === today) return clock;
  const locale = getLocale();
  if (day === today - 86_400_000) {
    const yesterday = relativeFormatter(locale).format(-1, 'day');
    return `${locale.startsWith('en') ? yesterday[0].toUpperCase() + yesterday.slice(1) : yesterday} ${clock}`;
  }
  return dayFormatter(locale, zone, parts.year === now.year).format(date);
}

export function formatDayLabel(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(getLocale(), {
    timeZone: serverTimeZone(),
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date);
}
export function formatDateTime(value: string | null | undefined, options: { seconds?: boolean } = {}): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(getLocale(), {
    timeZone: serverTimeZone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(options.seconds ? { second: '2-digit' as const } : {}),
    hourCycle: 'h23',
  }).format(date);
}

/** `10/26` from a `YYYY-MM-DD` key, for chart axes. */
export function formatDayShort(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  return `${Number(match[2])}/${Number(match[3])}`;
}

/** `13:00` from an ISO instant. */
export function formatHourMinute(value: string | Date | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const parts = zonedParts(date);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

export function formatDurationMinutes(minutes: number): string {
  const safe = Math.max(0, Math.round(minutes));
  const hours = Math.floor(safe / 60);
  const rest = safe % 60;
  const locale = getLocale();
  if (locale === 'en') {
    if (safe === 0) return '<1m';
    if (hours === 0) return `${rest}m`;
    return rest === 0 ? `${hours}h` : `${hours}h ${String(rest).padStart(2, '0')}m`;
  }
  const hourUnit = locale === 'zh-TW' ? '小時' : '小时';
  if (safe === 0) return locale === 'zh-TW' ? '不到 1 分鐘' : '不到 1 分钟';
  if (hours === 0) return `${rest} 分`;
  return rest === 0 ? `${hours} ${hourUnit}` : `${hours} ${hourUnit} ${rest} 分`;
}
