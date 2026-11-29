/**
 * One clock for the whole app.
 *
 * Every timestamp the server emits is UTC ISO; everything that has to name a
 * *day* or an *hour* (cost grouping, "today", archived-at labels) is computed in
 * this server's IANA zone, not in whatever zone the phone or laptop happens to
 * be in. The client receives `serverTime` + `timeZone` on connect and formats
 * with the same zone, so a session opened from another country still shows the
 * same day boundaries as the machine running Claude Code.
 */

const FALLBACK_ZONE = 'UTC';

function usableZone(zone: string | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

function detectZone(): string {
  const override = usableZone(process.env.HERMIT_TIME_ZONE?.trim());
  if (override) return override;
  try {
    return usableZone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? FALLBACK_ZONE;
  } catch {
    return FALLBACK_ZONE;
  }
}

export const SERVER_TIME_ZONE = detectZone();

/**
 * A caller-supplied zone, or the server's when `Intl` rejects it. Day math
 * throws on an unknown zone, so a bad value must become the default boundary
 * rather than an error page.
 */
export function resolveTimeZone(zone: string | undefined): string {
  return usableZone(zone?.trim()) ?? SERVER_TIME_ZONE;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let value = formatters.get(timeZone);
  if (value) return value;
  value = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    // `Intl` would otherwise print 24:00 for midnight in some zones.
    second: '2-digit',
    hourCycle: 'h23',
  });
  formatters.set(timeZone, value);
  return value;
}

export function zonedParts(date: Date, timeZone = SERVER_TIME_ZONE): ZonedParts {
  const parts = formatter(timeZone).formatToParts(date);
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
    millisecond: date.getUTCMilliseconds(),
  };
}

function toDate(value: Date | number | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidDayKey(value: string): boolean {
  const match = DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function formatDay(parts: ZonedParts): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function dayKey(value: Date | number | string, timeZone = SERVER_TIME_ZONE): string {
  const date = toDate(value);
  if (!date) return '';
  return formatDay(zonedParts(date, timeZone));
}

export function hourOfDay(value: Date | number | string, timeZone = SERVER_TIME_ZONE): number {
  const date = toDate(value);
  if (!date) return 0;
  return zonedParts(date, timeZone).hour;
}

/**
 * Day and hour from one `Intl` call. Cost aggregation asks for both on every
 * message; `formatToParts` is the hot spot, so asking twice doubles it.
 */
export function dayAndHour(
  value: Date | number | string,
  timeZone = SERVER_TIME_ZONE,
): { day: string | null; hour: number } {
  const date = toDate(value);
  if (!date) return { day: null, hour: 0 };
  const parts = zonedParts(date, timeZone);
  return { day: formatDay(parts), hour: parts.hour };
}

/** Calendar arithmetic on the day key; DST cannot make a day 23 or 25 hours here. */
export function addDays(day: string, amount: number): string {
  const match = DAY_RE.exec(day);
  if (!match) return day;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function compareDays(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function daysBetween(start: string, end: string): number {
  if (!isValidDayKey(start) || !isValidDayKey(end)) return 0;
  const a = Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8)));
  const b = Date.UTC(Number(end.slice(0, 4)), Number(end.slice(5, 7)) - 1, Number(end.slice(8)));
  return Math.round((b - a) / 86_400_000);
}

export function dayRange(start: string, end: string): string[] {
  const out: string[] = [];
  if (!isValidDayKey(start) || !isValidDayKey(end) || compareDays(start, end) > 0) return out;
  let cursor = start;
  // Defensive: a corrupt range must not allocate forever.
  for (let i = 0; i < 20_000 && compareDays(cursor, end) <= 0; i += 1) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

/**
 * The UTC instant at which `day` starts in `timeZone`.
 *
 * `Intl` only formats instants; it cannot construct one. Midnight can also be
 * skipped entirely (some zones jump 23:00 → 01:00), so a fixed-point guess is
 * not enough. The local date is monotonic in time, which makes the first
 * instant of `day` a binary search over a 28-hour window.
 */
export function startOfDay(day: string, timeZone = SERVER_TIME_ZONE): Date {
  const match = DAY_RE.exec(day);
  if (!match) return new Date(Number.NaN);
  const naive = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  const minute = 60_000;
  // A timezone offset never exceeds ±14h; the first minute of the local day
  // is inside this window.
  let low = Math.floor((naive - 14 * 3_600_000) / minute);
  let high = Math.ceil((naive + 14 * 3_600_000) / minute);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (dayKey(mid * minute, timeZone) < day) low = mid + 1;
    else high = mid;
  }
  const result = new Date(low * minute);
  return dayKey(result, timeZone) === day ? result : new Date(Number.NaN);
}

export function serverNow(): string {
  return new Date().toISOString();
}
