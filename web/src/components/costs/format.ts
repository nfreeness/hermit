/**
 * Shared number and date formatting for the costs page.
 */

import { getLocale } from '../../i18n/core';
import { compactNumber } from '../../utils/compact-number';
import { serverNowMs } from '../../state/serverClock';

export function money(value: number): string {
  if (!Number.isFinite(value)) return '$0';
  if (value > 0 && value < 0.01) return '<$0.01';
  return `$${value.toFixed(2)}`;
}

export function compact(value: number): string {
  return compactNumber(value);
}

/** `11月10日` from a `YYYY-MM-DD` key, for the phone page's compact labels.
    A range that leaves the current year keeps the year so two `11月10日`
    rows cannot be confused. */
export function dayMonth(day: string, withYear = false): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return new Intl.DateTimeFormat(getLocale(), {
    timeZone: 'UTC',
    ...(withYear ? { year: 'numeric' } : {}),
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function dayRange(start: string, end: string): string {
  const currentYear = String(new Date(serverNowMs()).getFullYear());
  const withYear = start.slice(0, 4) !== end.slice(0, 4) || end.slice(0, 4) !== currentYear;
  return start === end ? dayMonth(start, withYear) : `${dayMonth(start, withYear)} – ${dayMonth(end, withYear)}`;
}

/** A day list/tooltip only needs years when its own rows cross one. */
export function spansYears(days: { day: string }[]): boolean {
  return new Set(days.map((day) => day.day.slice(0, 4))).size > 1;
}

export function exact(value: number): string {
  return new Intl.NumberFormat(getLocale()).format(Math.round(value));
}

export function totalTokens(item: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number {
  return item.inputTokens + item.outputTokens + item.cacheReadTokens + item.cacheWriteTokens;
}
