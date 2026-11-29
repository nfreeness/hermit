import { getLocale } from '../i18n/core.ts';

/**
 * One duration formatter for the whole UI.
 *
 * Chinese keeps the chip-clock baseline: seconds under a minute, `12分05秒`
 * under an hour, then `1小时05分` / `1天02小时05分`. Digits sit against their
 * unit; no space is inserted between them. English uses the compact desktop
 * form (`12s`, `12m 05s`, `1h 05m`, `1d 02h 05m`), which needs no plural
 * branch. Taiwanese Chinese uses 小時.
 */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const locale = getLocale();

  if (locale === 'en') {
    if (totalSec < 60) return `${totalSec}s`;
    if (totalSec < 3_600) {
      return `${Math.floor(totalSec / 60)}m ${pad(totalSec % 60)}s`;
    }
    const days = Math.floor(totalSec / 86_400);
    const hours = Math.floor((totalSec % 86_400) / 3_600);
    const minutes = Math.floor((totalSec % 3_600) / 60);
    return days > 0 ? `${days}d ${pad(hours)}h ${pad(minutes)}m` : `${hours}h ${pad(minutes)}m`;
  }

  if (totalSec < 60) return `${totalSec}秒`;
  if (totalSec < 3_600) return `${Math.floor(totalSec / 60)}分${pad(totalSec % 60)}秒`;
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const hourUnit = locale === 'zh-TW' ? '小時' : '小时';
  return days > 0 ? `${days}天${pad(hours)}${hourUnit}${pad(minutes)}分` : `${hours}${hourUnit}${pad(minutes)}分`;
}
